mod auth;

use anyhow::Result;
use auth::{now, valid_id, Auth, Identity, COORDINATOR};
use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Path, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use clap::{Parser, Subcommand};
use futures_util::SinkExt;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Value};
use std::future::IntoFuture;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

const SCHEMA: &str = "
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY, worker TEXT NOT NULL, body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued', result TEXT,
        acknowledged INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS worker_pending ON tickets(worker)
        WHERE status IN ('queued','running');
    CREATE INDEX IF NOT EXISTS result_pending ON tickets(acknowledged)
        WHERE status IN ('done','failed');";

struct Broker {
    db: Mutex<Connection>,
    auth: Auth,
    changes: HashMap<String, watch::Sender<()>>,
    active: Mutex<HashSet<String>>,
}

struct Watcher {
    broker: Arc<Broker>,
    actor: String,
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.broker.active.lock().unwrap().remove(&self.actor);
    }
}

struct ApiError(StatusCode, &'static str);
type ApiResult<T> = std::result::Result<T, ApiError>;

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error": self.1}))).into_response()
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(error: rusqlite::Error) -> Self {
        eprintln!("SQLite: {error}");
        Self(StatusCode::INTERNAL_SERVER_ERROR, "Database error")
    }
}

const INVALID: StatusCode = StatusCode::BAD_REQUEST;
const FORBIDDEN: StatusCode = StatusCode::FORBIDDEN;
const CONFLICT: StatusCode = StatusCode::CONFLICT;
const MISSING: ApiError = ApiError(StatusCode::NOT_FOUND, "Ticket not found");

async fn identity(broker: &Broker, headers: &HeaderMap) -> ApiResult<Identity> {
    let id = broker
        .auth
        .identify(headers)
        .await
        .map_err(|_| {
            ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "OAuth introspection unavailable",
            )
        })?
        .ok_or(ApiError(StatusCode::UNAUTHORIZED, "Invalid bearer token"))?;
    if headers
        .get("x-ticket-actor")
        .is_some_and(|h| h.as_bytes() != id.actor.as_bytes())
    {
        return Err(ApiError(
            FORBIDDEN,
            "Bearer token does not match watcher identity",
        ));
    }
    Ok(id)
}

fn row_ticket(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?, "worker": row.get::<_, String>(1)?,
        "body": row.get::<_, String>(2)?, "status": row.get::<_, String>(3)?,
        "result": row.get::<_, Option<String>>(4)?, "acknowledged": row.get::<_, i64>(5)?,
    }))
}

fn lookup(db: &Connection, id: &str) -> rusqlite::Result<Option<Value>> {
    db.query_row(
        "SELECT id,worker,body,status,result,acknowledged FROM tickets WHERE id=?",
        [id],
        row_ticket,
    )
    .optional()
}

fn required_text<'a>(args: &'a Value, field: &str, limit: usize) -> ApiResult<&'a str> {
    args[field]
        .as_str()
        .filter(|text| !text.trim().is_empty() && text.chars().count() <= limit)
        .ok_or(ApiError(INVALID, "Invalid or missing text field"))
}

fn operate(broker: &Broker, actor: &str, op: &str, args: Value) -> ApiResult<Value> {
    let coordinator = actor == COORDINATOR;
    if !args.is_object() {
        return Err(ApiError(INVALID, "Expected a JSON object"));
    }
    if op == "list_workers" {
        if !coordinator {
            return Err(ApiError(FORBIDDEN, "Coordinator only"));
        }
        let active = broker.active.lock().unwrap();
        let mut workers: Vec<_> = broker
            .auth
            .actors
            .iter()
            .filter(|id| id.as_str() != COORDINATOR)
            .collect();
        workers.sort_unstable();
        return Ok(json!({"workers": workers.iter().map(|id|
            json!({"id": id, "online": active.contains(*id)})).collect::<Vec<_>>()}));
    }
    let db = broker.db.lock().unwrap();
    if op == "list_tasks" {
        let number =
            |field: &str, fallback: i64| args.get(field).map_or(Some(fallback), Value::as_i64);
        let limit = number("limit", 30).filter(|n| (1..=100).contains(n));
        let offset = number("offset", 0).filter(|n| *n >= 0);
        let (Some(limit), Some(offset)) = (limit, offset) else {
            return Err(ApiError(
                INVALID,
                "Expected limit 1..100 and a nonnegative offset",
            ));
        };
        let mut stmt = db.prepare_cached(
            "SELECT id,worker,status,acknowledged FROM tickets
            WHERE (?1='A' OR worker=?1) ORDER BY rowid DESC LIMIT ?2 OFFSET ?3",
        )?;
        let tasks = stmt
            .query_map(params![actor, limit, offset], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?, "worker": row.get::<_, String>(1)?,
                    "status": row.get::<_, String>(2)?, "acknowledged": row.get::<_, i64>(3)?,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        return Ok(json!({"tasks": tasks}));
    }
    if !matches!(
        op,
        "get_task" | "assign_task" | "claim_task" | "finish_task" | "ack_result"
    ) {
        return Err(ApiError(StatusCode::NOT_FOUND, "Unknown operation"));
    }
    let id = args["id"]
        .as_str()
        .filter(|id| valid_id(id, 80))
        .ok_or(ApiError(INVALID, "Expected a short ASCII ticket ID"))?;
    let existing = lookup(&db, id)?;
    if op == "assign_task" {
        if !coordinator {
            return Err(ApiError(FORBIDDEN, "Coordinator only"));
        }
        let worker = args["worker"]
            .as_str()
            .filter(|w| *w != COORDINATOR && broker.auth.actors.contains(*w))
            .ok_or(ApiError(INVALID, "Unknown worker ID"))?;
        let body = required_text(&args, "body", 8000)?;
        if let Some(row) = existing {
            return if row["worker"] == worker && row["body"] == body {
                Ok(row)
            } else {
                Err(ApiError(
                    CONFLICT,
                    "ID already belongs to a different assignment",
                ))
            };
        }
        db.execute(
            "INSERT INTO tickets(id,worker,body) VALUES (?,?,?)",
            params![id, worker, body],
        )?;
        broker.changes[worker].send_replace(());
        return lookup(&db, id)?.ok_or(MISSING);
    }

    let row = existing
        .filter(|row| coordinator || row["worker"] == actor)
        .ok_or(MISSING)?;
    let status = row["status"].as_str().unwrap_or_default();
    match op {
        "get_task" => return Ok(row),
        "ack_result" => {
            if !coordinator {
                return Err(ApiError(FORBIDDEN, "Coordinator only"));
            }
            if !matches!(status, "done" | "failed") {
                return Err(ApiError(CONFLICT, "No result yet"));
            }
            db.execute("UPDATE tickets SET acknowledged=1 WHERE id=?", [id])?;
            broker.changes[COORDINATOR].send_replace(());
        }
        _ => {
            if row["worker"] != actor {
                return Err(ApiError(FORBIDDEN, "Assigned worker only"));
            }
            if op == "claim_task" {
                if status != "queued" {
                    return Ok(json!({"claimed_now": false, "status": status}));
                }
                db.execute("UPDATE tickets SET status='running' WHERE id=?", [id])?;
                return Ok(json!({"claimed_now": true, "status": "running", "body": row["body"]}));
            }
            let final_status = args["status"]
                .as_str()
                .filter(|s| matches!(*s, "done" | "failed"))
                .ok_or(ApiError(INVALID, "Expected done or failed"))?;
            let result = required_text(&args, "result", 12000)?;
            if status == "running" {
                db.execute(
                    "UPDATE tickets SET status=?,result=? WHERE id=?",
                    params![final_status, result, id],
                )?;
                broker.changes[COORDINATOR].send_replace(());
                broker.changes[actor].send_replace(());
            } else if status != final_status || row["result"] != result {
                return Err(ApiError(
                    CONFLICT,
                    "Claim the ticket first; a final result is immutable",
                ));
            }
        }
    }
    lookup(&db, id)?.ok_or(MISSING)
}

async fn tools(
    State(broker): State<Arc<Broker>>,
    Path(op): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> ApiResult<Json<Value>> {
    let identity = identity(&broker, &headers).await?;
    let args = serde_json::from_slice(&body).map_err(|_| ApiError(INVALID, "Invalid JSON"))?;
    let result = tokio::task::spawn_blocking(move || operate(&broker, &identity.actor, &op, args))
        .await
        .map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "Task failed"))??;
    Ok(Json(result))
}

fn pending(broker: &Broker, actor: &str) -> rusqlite::Result<Vec<(String, Value)>> {
    let db = broker.db.lock().unwrap();
    let sql = if actor == COORDINATOR {
        "SELECT id,worker,status FROM tickets WHERE status IN ('done','failed') AND acknowledged=0 ORDER BY rowid"
    } else {
        "SELECT id,worker,status FROM tickets WHERE worker=? AND status IN ('queued','running') ORDER BY rowid"
    };
    let mut query = db.prepare_cached(sql)?;
    let params = if actor == COORDINATOR {
        vec![]
    } else {
        vec![actor]
    };
    let rows = query.query_map(rusqlite::params_from_iter(params), |row| {
        let id = row.get::<_, String>(0)?;
        let status = row.get::<_, String>(2)?;
        let kind = match status.as_str() {
            "queued" => "assigned",
            "running" => "recover",
            _ => "result",
        };
        Ok((id.clone(), json!({"id": id, "worker": row.get::<_, String>(1)?, "status": status, "kind": kind})))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

async fn bridge(mut ws: WebSocket, watcher: Watcher, expires: Option<u64>) -> Result<()> {
    let mut changes = watcher.broker.changes[&watcher.actor].subscribe();
    let mut sent = HashSet::new();
    let expiration = async {
        if let Some(seconds) = expires {
            tokio::time::sleep(Duration::from_secs(seconds).saturating_sub(now())).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::pin!(expiration);
    let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
    let mut awaiting_pong = false;
    let mut refresh = true;
    loop {
        if refresh {
            changes.borrow_and_update();
            let broker = Arc::clone(&watcher.broker);
            let actor = watcher.actor.clone();
            let rows = tokio::task::spawn_blocking(move || pending(&broker, &actor)).await??;
            let mut current = HashSet::with_capacity(rows.len());
            for (id, event) in rows {
                if !sent.contains(&id) {
                    tokio::select! {
                        _ = &mut expiration => {
                            ws.send(Message::Close(Some(CloseFrame {code: 1008, reason: "Access token expired".into()}))).await?;
                            return Ok(());
                        }
                        result = tokio::time::timeout(Duration::from_secs(5), ws.send(Message::Text(event.to_string().into()))) => result??,
                    }
                }
                current.insert(id);
            }
            sent = current;
            refresh = false;
        }
        tokio::select! {
            _ = &mut expiration => {
                ws.send(Message::Close(Some(CloseFrame {code: 1008, reason: "Access token expired".into()}))).await?;
                break;
            }
            _ = changes.changed() => refresh = true,
            _ = heartbeat.tick() => {
                if awaiting_pong { break; }
                ws.send(Message::Ping(axum::body::Bytes::new())).await?;
                awaiting_pong = true;
            }
            message = ws.recv() => match message {
                Some(Ok(Message::Pong(_))) => awaiting_pong = false,
                Some(Ok(Message::Ping(_))) => ws.flush().await?,
                Some(Ok(Message::Text(_) | Message::Binary(_))) => {
                    ws.send(Message::Close(Some(CloseFrame {code: 1003, reason: "Use HTTP for commands".into()}))).await?;
                    break;
                }
                _ => break,
            },
        }
    }
    Ok(())
}

async fn events(
    State(broker): State<Arc<Broker>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> ApiResult<Response> {
    let id = identity(&broker, &headers).await?;
    if !broker.active.lock().unwrap().insert(id.actor.clone()) {
        return Err(ApiError(CONFLICT, "This identity already has a watcher"));
    }
    let watcher = Watcher {
        actor: id.actor,
        broker,
    };
    Ok(upgrade
        .max_message_size(4096)
        .max_frame_size(4096)
        .on_upgrade(move |socket| async move {
            let _ = bridge(socket, watcher, id.expires).await;
        }))
}

#[derive(Parser)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Init {
        #[arg(long)]
        keys: PathBuf,
        #[arg(long = "worker")]
        workers: Vec<String>,
    },
    AddWorker {
        #[arg(long)]
        keys: PathBuf,
        #[arg(long)]
        worker: String,
    },
    Serve {
        #[arg(long)]
        keys: Option<PathBuf>,
        #[arg(long)]
        oauth_config: Option<PathBuf>,
        #[arg(long, default_value = "tickets.sqlite3")]
        db: PathBuf,
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = 8765)]
        port: u16,
        #[arg(long)]
        socket: Option<PathBuf>,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    match Cli::parse().command {
        Command::Init { keys, workers } => auth::init_keys(&keys, workers),
        Command::AddWorker { keys, worker } => auth::add_worker(&keys, &worker),
        Command::Serve {
            keys,
            oauth_config,
            db,
            host,
            port,
            socket,
        } => {
            let auth = Auth::load(keys.as_deref(), oauth_config.as_deref())?;
            let db = Connection::open(db)?;
            db.busy_timeout(Duration::from_secs(5))?;
            db.execute_batch(SCHEMA)?;
            let changes = auth
                .actors
                .iter()
                .map(|actor| (actor.clone(), watch::channel(()).0))
                .collect();
            let broker = Arc::new(Broker {
                db: Mutex::new(db),
                auth,
                changes,
                active: Mutex::new(HashSet::new()),
            });
            let app = Router::new()
                .route("/v1/tools/{op}", post(tools))
                .route("/v1/events", get(events))
                .layer(DefaultBodyLimit::max(128 * 1024))
                .with_state(broker);
            if let Some(path) = socket {
                #[cfg(unix)]
                {
                    use std::{
                        fs,
                        os::unix::fs::{MetadataExt, PermissionsExt},
                    };
                    let listener = tokio::net::UnixListener::bind(&path)?;
                    let metadata = fs::symlink_metadata(&path)?;
                    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
                    let result = tokio::select! {
                        result = axum::serve(listener, app).into_future() => result,
                        _ = shutdown() => Ok(()),
                    };
                    if fs::symlink_metadata(&path).is_ok_and(|current| {
                        current.ino() == metadata.ino() && current.dev() == metadata.dev()
                    }) {
                        fs::remove_file(&path)?;
                    }
                    result?;
                }
                #[cfg(not(unix))]
                anyhow::bail!(
                    "Unix sockets are unavailable on this platform: {}",
                    path.display()
                );
            } else {
                let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
                println!("Listening on {}", listener.local_addr()?);
                axum::serve(listener, app).await?;
            }
            Ok(())
        }
    }
}

#[cfg(unix)]
async fn shutdown() {
    use tokio::signal::unix::{signal, SignalKind};
    match signal(SignalKind::terminate()) {
        Ok(mut term) => tokio::select! {
            _ = term.recv() => {},
            _ = tokio::signal::ctrl_c() => {},
        },
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
}
