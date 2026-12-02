"""A small, single-process SQLite ticket broker. Start with 'init', then 'serve'."""
import argparse
import asyncio
import hmac
import re
import secrets
import sqlite3
from contextlib import closing, suppress
from pathlib import Path

from aiohttp import web

ACTORS = ("A", "B", "C")
ACTOR_KEY = web.RequestKey("actor", str)
TICKET_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}")


def init_keys(path):
    # Refuse to replace identities, including on a concurrent second init.
    path.mkdir(mode=0o700, parents=True, exist_ok=False)
    for actor in ACTORS:
        name = path / f"{actor}.token"
        with name.open("x", encoding="ascii") as f:
            name.chmod(0o600)
            f.write(secrets.token_urlsafe(32) + "\n")


def database(path):
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("""CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY, worker TEXT NOT NULL, body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued', result TEXT,
        acknowledged INTEGER NOT NULL DEFAULT 0
    )""")
    return db


def fail(status, message):
    return web.json_response({"error": message}, status=status)


def valid_text(args, key, limit):
    value = args.get(key)
    return isinstance(value, str) and 0 < len(value.strip()) and len(value) <= limit


def app_for(db, keys):
    active = {}
    changed = {actor: asyncio.Event() for actor in ACTORS}

    @web.middleware
    async def identify(request, handler):
        auth = request.headers.get("Authorization", "")
        if not auth.isascii() or not auth.startswith("Bearer "):
            return fail(401, "Missing bearer token")
        for actor, key in keys.items():
            if hmac.compare_digest(auth[7:], key):
                if request.headers.get("X-Ticket-Actor", actor) != actor:
                    return fail(403, "Key does not match the configured watcher identity")
                request[ACTOR_KEY] = actor
                return await handler(request)
        return fail(401, "Invalid bearer token")

    def lookup(ticket_id):
        return db.execute("SELECT * FROM tickets WHERE id=?", (ticket_id,)).fetchone()

    async def operate(request):
        actor, operation = request[ACTOR_KEY], request.match_info["operation"]
        try:
            args = await request.json()
        except (ValueError, UnicodeError):
            return fail(400, "Invalid JSON")
        if not isinstance(args, dict):
            return fail(400, "Expected a JSON object")
        if operation == "list_tasks":
            limit, offset = args.get("limit", 30), args.get("offset", 0)
            if type(limit) is not int or not 1 <= limit <= 100 or type(offset) is not int or not 0 <= offset < 2**63:
                return fail(400, "Expected limit 1..100 and a nonnegative offset")
            rows = db.execute("""SELECT id,worker,status,acknowledged FROM tickets
                WHERE (?='A' OR worker=?) ORDER BY rowid DESC LIMIT ? OFFSET ?""",
                (actor, actor, limit, offset))
            return web.json_response({"tasks": [dict(row) for row in rows]})

        if operation not in {"get_task", "assign_task", "claim_task", "finish_task", "ack_result"}:
            return fail(404, "Unknown operation")
        ticket_id = args.get("id")
        if not isinstance(ticket_id, str) or not TICKET_ID.fullmatch(ticket_id):
            return fail(400, "Expected a short ASCII ticket ID")
        row = lookup(ticket_id)

        if operation == "assign_task":
            if actor != "A":
                return fail(403, "Coordinator only")
            worker, body = args.get("worker"), args.get("body")
            if worker not in ("B", "C") or not valid_text(args, "body", 8000):
                return fail(400, "Specify worker B or C and a body up to 8000 characters")
            if row and (row["worker"] != worker or row["body"] != body):
                return fail(409, "ID already belongs to a different assignment")
            if row is None:
                with db:
                    db.execute("INSERT INTO tickets(id,worker,body) VALUES (?,?,?)",
                               (ticket_id, worker, body))
                changed[worker].set()
            return web.json_response(dict(lookup(ticket_id)))

        if row is None or (actor != "A" and actor != row["worker"]):
            return fail(404, "Ticket not found")
        if operation == "get_task":
            return web.json_response(dict(row))

        if operation == "ack_result":
            if actor != "A":
                return fail(403, "Coordinator only")
            if row["status"] not in ("done", "failed"):
                return fail(409, "No result yet")
            with db:
                db.execute("UPDATE tickets SET acknowledged=1 WHERE id=?", (ticket_id,))
            changed["A"].set()
        else:
            if actor != row["worker"]:
                return fail(403, "Assigned worker only")
            if operation == "claim_task":
                # A retry distinguishes an existing claim from permission to start fresh.
                with db:
                    updated = db.execute("UPDATE tickets SET status='running' WHERE id=? AND status='queued'",
                                         (ticket_id,)).rowcount
                return web.json_response({"claimed_now": bool(updated), "status": lookup(ticket_id)["status"]})

            status, result = args.get("status"), args.get("result")
            if status not in ("done", "failed") or not valid_text(args, "result", 12000):
                return fail(400, "Expected done/failed and result text up to 12000 characters")
            if row["status"] == "running":
                with db:
                    db.execute("UPDATE tickets SET status=?,result=? WHERE id=?", (status, result, ticket_id))
                changed["A"].set()
                changed[actor].set()
            elif row["status"] != status or row["result"] != result:
                return fail(409, "Claim the ticket first; a final result is immutable")
        return web.json_response(dict(lookup(ticket_id)))

    def pending(actor):
        if actor == "A":
            return db.execute("""SELECT id,worker,status FROM tickets
                WHERE status IN ('done','failed') AND acknowledged=0 ORDER BY rowid""").fetchall()
        return db.execute("""SELECT id,worker,status FROM tickets WHERE worker=?
            AND status IN ('queued','running') ORDER BY rowid""", (actor,)).fetchall()

    async def push_pending(ws, actor):
        # SQLite is the source of truth. The event only wakes the query.
        sent = set()
        while True:
            changed[actor].clear()
            rows = pending(actor)
            sent.intersection_update(row["id"] for row in rows)
            for row in rows:
                if row["id"] in sent:
                    continue
                status = row["status"]
                kind = {"queued": "assigned", "running": "recover"}.get(status, "result")
                await ws.send_json({"kind": kind, **dict(row)})
                sent.add(row["id"])
            await changed[actor].wait()

    async def socket(request):
        actor = request[ACTOR_KEY]
        if actor in active:
            return fail(409, "This identity already has a watcher")
        ws = web.WebSocketResponse(heartbeat=20, max_msg_size=4096)
        active[actor] = ws
        try:
            await ws.prepare(request)
            async def receive():
                async for message in ws:
                    if message.type in (web.WSMsgType.TEXT, web.WSMsgType.BINARY):
                        await ws.close(code=1003, message=b"Use HTTP for commands")
                        break
            tasks = [asyncio.create_task(push_pending(ws, actor)), asyncio.create_task(receive())]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    with suppress(ConnectionError):
                        task.result()
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            active.pop(actor, None)
        return ws

    async def shutdown(app):
        await asyncio.gather(*(ws.close(code=1001) for ws in list(active.values())))

    app = web.Application(middlewares=[identify], client_max_size=128*1024)
    app.router.add_post("/v1/tools/{operation}", operate)
    app.router.add_get("/v1/events", socket)
    app.on_shutdown.append(shutdown)
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    init = actions.add_parser("init")
    init.add_argument("--keys", type=Path, required=True)
    serve = actions.add_parser("serve")
    serve.add_argument("--keys", type=Path, required=True)
    serve.add_argument("--db", type=Path, default=Path("tickets.sqlite3"))
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if args.action == "init":
        init_keys(args.keys)
    else:
        keys = {actor: (args.keys / f"{actor}.token").read_text(encoding="ascii").strip() for actor in ACTORS}
        if len(set(keys.values())) != len(ACTORS) or any(len(k) < 32 for k in keys.values()):
            parser.error("Each identity requires a different, nonempty key generated by init")
        with closing(database(args.db)) as db:
            web.run_app(app_for(db, keys), host=args.host, port=args.port)
