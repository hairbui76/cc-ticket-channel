use anyhow::{bail, Context, Result};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const COORDINATOR: &str = "A";

pub fn valid_id(id: &str, max: usize) -> bool {
    !id.is_empty()
        && id.len() <= max
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

pub fn now() -> Duration {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
}

fn fingerprint(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

pub fn init_keys(path: &Path, mut workers: Vec<String>) -> Result<()> {
    if workers.is_empty() {
        workers = vec!["B".into(), "C".into()];
    }
    let mut seen = HashSet::new();
    for worker in &workers {
        if !valid_id(worker, 64)
            || worker.eq_ignore_ascii_case(COORDINATOR)
            || !seen.insert(worker.to_ascii_lowercase())
        {
            bail!("Invalid, duplicate or reserved worker ID: {worker}");
        }
    }
    fs::create_dir_all(
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?;
    let mut dir = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.create(path).context("Create a new key directory")?;
    for actor in std::iter::once(COORDINATOR).chain(workers.iter().map(String::as_str)) {
        write_key(path, actor)?;
    }
    Ok(())
}

pub fn add_worker(path: &Path, worker: &str) -> Result<()> {
    if !valid_id(worker, 64) || worker.eq_ignore_ascii_case(COORDINATOR) {
        bail!("Invalid or reserved worker ID");
    }
    if !path.join("A.token").is_file() {
        bail!("Initialize the static key directory first");
    }
    for file in fs::read_dir(path)? {
        if file?
            .file_name()
            .to_string_lossy()
            .eq_ignore_ascii_case(&format!("{worker}.token"))
        {
            bail!("A worker already uses that ID");
        }
    }
    write_key(path, worker)
}

fn write_key(path: &Path, actor: &str) -> Result<()> {
    use std::io::Write;
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("{e}"))?;
    let mut opts = fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let token = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<Vec<_>>()
        .concat();
    writeln!(opts.open(path.join(format!("{actor}.token")))?, "{token}")?;
    Ok(())
}

#[derive(Clone)]
pub struct Identity {
    pub actor: String,
    pub expires: Option<u64>,
}

#[derive(Deserialize)]
struct OAuthConfig {
    introspection_url: String,
    client_id: String,
    client_secret: String,
    issuer: String,
    audience: String,
    scope: String,
    actors: HashMap<String, String>,
    #[serde(default = "default_cache")]
    cache_seconds: u64,
}

fn default_cache() -> u64 {
    5
}

type TokenCache = HashMap<[u8; 32], (Instant, Identity)>;

struct OAuth {
    config: OAuthConfig,
    actor_by_client: HashMap<String, String>,
    client: reqwest::Client,
    cache: Mutex<TokenCache>,
}

pub struct Auth {
    keys: HashMap<[u8; 32], String>,
    oauth: Option<OAuth>,
    pub actors: HashSet<String>,
}

impl Auth {
    pub fn load(keys: Option<&Path>, oauth: Option<&Path>) -> Result<Self> {
        let mut keymap = HashMap::new();
        let mut actors = HashSet::new();
        if let Some(dir) = keys {
            for file in fs::read_dir(dir)? {
                let path = file?.path();
                if path.extension().and_then(|s| s.to_str()) != Some("token") {
                    continue;
                }
                let actor = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .context("Invalid token filename")?;
                let raw = fs::read_to_string(&path)?;
                let token = raw.trim();
                if !valid_id(actor, 64)
                    || token.len() < 32
                    || !token.bytes().all(|b| b.is_ascii_graphic())
                    || keymap
                        .insert(fingerprint(token), actor.to_owned())
                        .is_some()
                {
                    bail!("Invalid or duplicate token in {}", path.display());
                }
                actors.insert(actor.to_owned());
            }
        }
        let oauth = oauth
            .map(|path| -> Result<OAuth> {
                let config: OAuthConfig = serde_json::from_slice(&fs::read(path)?)?;
                let url = reqwest::Url::parse(&config.introspection_url)?;
                if url.scheme() != "https"
                    || url.host().is_none()
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.fragment().is_some()
                    || config.cache_seconds > 30
                    || [
                        &config.client_id,
                        &config.client_secret,
                        &config.issuer,
                        &config.audience,
                        &config.scope,
                    ]
                    .iter()
                    .any(|s| s.trim().is_empty())
                {
                    bail!("Invalid OAuth introspection settings");
                }
                let mut actor_by_client = HashMap::new();
                for (actor, client) in &config.actors {
                    if !valid_id(actor, 64)
                        || client.trim().is_empty()
                        || actor_by_client
                            .insert(client.clone(), actor.clone())
                            .is_some()
                    {
                        bail!("Invalid OAuth actor or duplicate client ID");
                    }
                    actors.insert(actor.clone());
                }
                Ok(OAuth {
                    config,
                    actor_by_client,
                    cache: Mutex::new(HashMap::new()),
                    client: reqwest::Client::builder()
                        .timeout(Duration::from_secs(8))
                        .redirect(reqwest::redirect::Policy::none())
                        .build()?,
                })
            })
            .transpose()?;
        let folded: HashSet<_> = actors
            .iter()
            .map(|actor| actor.to_ascii_lowercase())
            .collect();
        if !actors.contains(COORDINATOR) || actors.len() < 2 || folded.len() != actors.len() {
            bail!("Configure actor A and at least one worker with a distinct ID");
        }
        Ok(Self {
            keys: keymap,
            oauth,
            actors,
        })
    }

    pub async fn identify(&self, headers: &HeaderMap) -> Result<Option<Identity>> {
        let Some(token) = headers
            .get("authorization")
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.strip_prefix("Bearer "))
            .filter(|t| !t.is_empty())
        else {
            return Ok(None);
        };
        let digest = fingerprint(token);
        if let Some(actor) = self.keys.get(&digest) {
            return Ok(Some(Identity {
                actor: actor.clone(),
                expires: None,
            }));
        }
        if let Some(oauth) = &self.oauth {
            return oauth.verify(token, digest).await;
        }
        Ok(None)
    }
}

impl OAuth {
    async fn verify(&self, token: &str, digest: [u8; 32]) -> Result<Option<Identity>> {
        {
            let mut cache = self.cache.lock().unwrap();
            if let Some((until, identity)) = cache.get(&digest) {
                if *until > Instant::now() && identity.expires.unwrap_or(0) > now().as_secs() {
                    return Ok(Some(identity.clone()));
                }
                cache.remove(&digest);
            }
        }
        let form = form_urlencoded::Serializer::new(String::new())
            .append_pair("token", token)
            .append_pair("token_type_hint", "access_token")
            .finish();
        let encode = |s: &str| form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
        let response = self
            .client
            .post(self.config.introspection_url.clone())
            .basic_auth(
                encode(&self.config.client_id),
                Some(encode(&self.config.client_secret)),
            )
            .header("content-type", "application/x-www-form-urlencoded")
            .body(form)
            .send()
            .await?;
        if response.status() != reqwest::StatusCode::OK {
            bail!("Unexpected introspection status");
        }
        let claims: Value = response.json().await?;
        let actor = claims["client_id"]
            .as_str()
            .and_then(|client| self.actor_by_client.get(client));
        let expires = claims["exp"].as_u64().filter(|exp| *exp > now().as_secs());
        let audience = &claims["aud"];
        let valid_audience = audience.as_str() == Some(self.config.audience.as_str())
            || audience.as_array().is_some_and(|entries| {
                entries
                    .iter()
                    .any(|v| v.as_str() == Some(self.config.audience.as_str()))
            });
        let valid_scope = claims["scope"].as_str().is_some_and(|scopes| {
            scopes
                .split_whitespace()
                .any(|scope| scope == self.config.scope)
        });
        if claims["active"].as_bool() != Some(true)
            || claims["iss"].as_str() != Some(self.config.issuer.as_str())
            || !valid_audience
            || !valid_scope
        {
            return Ok(None);
        }
        let (Some(actor), Some(expires)) = (actor, expires) else {
            return Ok(None);
        };
        let identity = Identity {
            actor: actor.clone(),
            expires: Some(expires),
        };
        if self.config.cache_seconds > 0 {
            let mut cache = self.cache.lock().unwrap();
            if cache.len() >= 128 {
                cache.clear();
            }
            cache.insert(
                digest,
                (
                    Instant::now() + Duration::from_secs(self.config.cache_seconds),
                    identity.clone(),
                ),
            );
        }
        Ok(Some(identity))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::Form, routing::post, Json, Router};
    use serde_json::json;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[tokio::test]
    async fn introspection_checks_actor_audience_scope_and_expiration() -> Result<()> {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let app = Router::new().route(
            "/introspect",
            post(move |headers: HeaderMap, Form(form): Form<HashMap<String, String>>| {
                let seen = Arc::clone(&seen);
                async move {
                    assert_eq!(headers["authorization"], "Basic YnJva2VyOnNlY3JldA==");
                    assert_eq!(form["token_type_hint"], "access_token");
                    seen.fetch_add(1, Ordering::Relaxed);
                    let token = &form["token"];
                    Json(json!({
                        "active": true, "client_id": "worker-review", "iss": "https://issuer.example",
                        "aud": [if token == "wrong-aud" { "other" } else { "tickets" }],
                        "scope": if token == "wrong-scope" { "other" } else { "tickets" },
                        "exp": now().as_secs() + if token == "expired" { 0 } else { 60 }
                    }))
                }
            }),
        );
        let listen = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listen.local_addr()?;
        tokio::spawn(async move { axum::serve(listen, app).await.unwrap() });
        // The local test fixture uses HTTP. Auth::load requires HTTPS in deployments.
        let oauth = OAuth {
            config: OAuthConfig {
                introspection_url: format!("http://{address}/introspect"),
                client_id: "broker".into(),
                client_secret: "secret".into(),
                issuer: "https://issuer.example".into(),
                audience: "tickets".into(),
                scope: "tickets".into(),
                actors: HashMap::new(),
                cache_seconds: 5,
            },
            actor_by_client: HashMap::from([("worker-review".into(), "review".into())]),
            client: reqwest::Client::builder().no_proxy().build()?,
            cache: Mutex::new(HashMap::new()),
        };
        for token in ["wrong-aud", "wrong-scope", "expired"] {
            assert!(oauth.verify(token, fingerprint(token)).await?.is_none());
        }
        for _ in 0..2 {
            assert_eq!(
                oauth.verify("ok", fingerprint("ok")).await?.unwrap().actor,
                "review"
            );
        }
        assert_eq!(calls.load(Ordering::Relaxed), 4);
        Ok(())
    }
}
