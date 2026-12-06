"""Exercise the actual MCP stdio processes, WebSocket delivery and PostgreSQL recovery.

Needs TEST_DATABASE_URL: a PostgreSQL role that may create databases. Each test gets its own
throwaway database (see ts/testing.ts).
"""
import argparse
import asyncio
import json
import os
import secrets
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import uuid
from contextlib import AsyncExitStack
from pathlib import Path

import aiohttp

from channel import ACTOR_ID

ROOT = Path(__file__).resolve().parent
BUN = os.getenv("TICKET_BUN") or shutil.which("bun")
BROKER = shlex.split(os.environ["TICKET_BROKER_CMD"]) if "TICKET_BROKER_CMD" in os.environ else [
    BUN or "bun", str(ROOT / "ts" / "broker.ts")
]
DEFAULT_COORDINATOR = "A"
WORKERS = ("B", "C", "docs-3", "review-4")
CODE_MODE = os.getenv("TICKET_TEST_CODE_MODE") == "1"
# Child processes must never pick up a real watcher's broker, token or mode from this shell.
for _name in [name for name in os.environ if name.startswith("TICKET_")]:
    del os.environ[_name]
os.environ["TICKET_FABLE_PROBE_SECONDS"] = "0"


def coordinator_id(value, workers):
    if not ACTOR_ID.fullmatch(value) or value.lower() in {worker.lower() for worker in workers}:
        raise argparse.ArgumentTypeError("expected an actor ID distinct from the fixture workers")
    return value


def write_keys(directory, coordinator, workers):
    directory.mkdir(mode=0o700)
    files = {actor: directory / f"{actor}.token" for actor in (coordinator, *workers)}
    for file in files.values():
        file.write_text(secrets.token_hex(32) + "\n", encoding="ascii")
        file.chmod(0o600)
    return files


class TestDatabase:
    """A throwaway PostgreSQL database and the URL file the broker reads."""

    def __init__(self, root, bun=BUN):
        self.bun = bun
        result = subprocess.run([self.bun, str(ROOT / "ts" / "testing.ts"), "create", "smoke"],
                                check=True, capture_output=True, text=True)
        self.url = result.stdout.strip()
        self.file = Path(root) / "database-url"
        self.file.write_text(self.url + "\n")
        self.file.chmod(0o600)

    def drop(self):
        subprocess.run([self.bun, str(ROOT / "ts" / "testing.ts"), "drop", self.url], check=True)


async def reset_sessions(url, coordinator_token, *actors):
    """Press Reset session in the dashboard: a new watcher process brings a new session id."""
    async with aiohttp.ClientSession() as http:
        async with http.post(url + "/api/session", json={"token": coordinator_token},
                             headers={"X-Ticket-Dashboard": "1"}) as res:
            assert res.status == 200, res.status
            cookie = res.headers["Set-Cookie"].split(";")[0]
        for actor in actors:
            async with http.post(f"{url}/api/actors/{actor}/reset-session",
                                 headers={"Cookie": cookie, "X-Ticket-Dashboard": "1"}) as res:
                assert res.status == 200, res.status


async def stop(process):
    if process.returncode is None:
        process.terminate()
        await asyncio.wait_for(process.wait(), 5)


class Peer:
    def __init__(self, process):
        self.process = process
        self.calls = {}
        self.events = asyncio.Queue()
        self.sequence = 0
        self.reader = asyncio.create_task(self.read())

    @classmethod
    async def launch(cls, actor, url, keyfile, stack, code_mode=False):
        process = await asyncio.create_subprocess_exec(
            sys.executable, str(Path(__file__).with_name("channel.py")), "--actor", actor,
            "--broker", url, "--token-file", str(keyfile), *(["--code-mode"] if code_mode else []),
            # No Fable probe: this machine may hold a real setup token.
            # A settings file of its own: the watcher reads (and on a model push writes) it, never ~/.claude.
            env={**os.environ, "TICKET_FABLE_PROBE_SECONDS": "0",
                 "TICKET_CLAUDE_SETTINGS": str(Path(keyfile).with_name(f"{actor}-claude-settings.json")),
                 "TICKET_ACCOUNT": f"{actor.lower()}@example.test",
                 "TICKET_USAGE_FILE": str(Path(keyfile).with_name(f"{actor}-usage.json")),
                 # Token counting gets its own (absent) status-line handoff and checkpoint in the temp dir:
                 # otherwise channel.py finds the Claude process running this test, reads its real handoff
                 # and can write checkpoints into ~/.ticket-channel.
                 "TICKET_TOKENS_SOURCE": str(Path(keyfile).with_name(f"{actor}-no-handoff.json")),
                 "TICKET_TOKENS_STATE": str(Path(keyfile).with_name(f"{actor}-tokens-state.json"))},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        peer = cls(process)
        stack.push_async_callback(peer.close)
        answer = await peer.rpc("initialize", {"protocolVersion": "2025-06-18",
            "capabilities": {}, "clientInfo": {"name": "smoke", "version": "1"}})
        assert "claude/channel" in answer["capabilities"]["experimental"]
        await peer.send({"method": "notifications/initialized"})
        return peer

    async def read(self):
        async for raw in self.process.stdout:
            message = json.loads(raw)
            if "id" in message:
                self.calls.pop(message["id"]).set_result(message)
            elif message.get("method") == "notifications/claude/channel":
                await self.events.put(message["params"]["meta"])

    async def send(self, payload):
        self.process.stdin.write((json.dumps({"jsonrpc": "2.0", **payload}) + "\n").encode())
        await self.process.stdin.drain()

    async def rpc(self, method, params):
        self.sequence += 1
        ident = self.sequence
        waiting = asyncio.get_running_loop().create_future()
        self.calls[ident] = waiting
        await self.send({"id": ident, "method": method, "params": params})
        return (await asyncio.wait_for(waiting, 15))["result"]

    async def tool(self, name, **args):
        result = await self.rpc("tools/call", {"name": name, "arguments": args})
        if result.get("isError"):
            raise ValueError(result["content"][0]["text"])
        return json.loads(result["content"][0]["text"])

    async def event(self):
        return await asyncio.wait_for(self.events.get(), 12)

    async def close(self):
        if self.process.returncode is None:
            self.process.stdin.close()
            try:
                await asyncio.wait_for(self.process.wait(), 3)
            except TimeoutError:
                self.process.terminate()
                await self.process.wait()
        await self.reader


@unittest.skipUnless(os.getenv("TEST_DATABASE_URL"), "Needs TEST_DATABASE_URL to create a throwaway PostgreSQL database")
class RoundTrip(unittest.IsolatedAsyncioTestCase):
    coordinator = DEFAULT_COORDINATOR

    @unittest.skipIf(os.name == "nt" or BUN is None, "App Server fixture needs Bun and an executable script")
    async def test_codex_worker(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            keys = root / "keys"
            files = write_keys(keys, self.coordinator, ("B", "C"))
            database = TestDatabase(root)
            self.addCleanup(database.drop)
            mock = root / "mock-codex"
            mock.write_text("#!" + sys.executable + "\n" + r"""
import json, os, sys
from pathlib import Path

def send(payload):
    print(json.dumps(payload), flush=True)

assert sys.argv[1:] == ["app-server", "--listen", "stdio://"]
assert not any(key.startswith("TICKET_") for key in os.environ)
thread_count = 0
thread_id = None
for line in sys.stdin:
    msg = json.loads(line)
    method, params = msg.get("method"), msg.get("params", {})
    if method == "initialized":
        continue
    if method.startswith("account/"):  # usage reads: answered as a signed-out App Server would
        send({"id": msg["id"], "error": {"code": -32600, "message": "not signed in"}})
        continue
    if method in ("model/list", "config/read"):  # model discovery: unavailable, the worker goes on without it
        send({"id": msg["id"], "error": {"code": -32601, "message": "method not found"}})
        continue
    if method == "initialize":
        result = {}
    elif method == "thread/start":
        assert params["approvalPolicy"] == "never"
        # Goal 15: a ticket thread is non-ephemeral (continue_of resumes it), any other thread stays ephemeral
        # (codex-app-server.ts ephemeral: !ticket); its first turn shows which it is, so it is checked there.
        thread_ephemeral = params["ephemeral"]
        assert thread_id is None
        thread_count += 1
        thread_id = f"test-thread-{thread_count}"
        with Path("starts").open("a") as starts:
            starts.write(thread_id + "\n")
        result = {"thread": {"id": thread_id}}
    elif method == "turn/start":
        assert params["sandboxPolicy"]["networkAccess"] is False
        assert params["sandboxPolicy"]["writableRoots"] == [os.getcwd()]
        assert thread_id is not None and params["threadId"] == thread_id
        ticket = params["input"][0]["text"].splitlines()[0].removeprefix("Ticket ")
        assert thread_ephemeral is (not params["input"][0]["text"].startswith("Ticket "))
        with Path("runs").open("a") as runs:
            runs.write(f"{thread_id} {ticket}\n")
        ids = {"threadId": thread_id, "turnId": "test-turn"}
        if ticket == "codex-review":
            send({"method": "item/completed", "params": {**ids,
                  "item": {"type": "agentMessage", "phase": "commentary", "text": "Working"}}})
            send({"method": "item/completed", "params": {**ids,
                  "item": {"type": "agentMessage", "phase": "final_answer", "text": "Review complete"}}})
        turn = {"id": "test-turn", "status": "completed" if ticket == "codex-review" else "failed"}
        send({"method": "turn/completed", "params": {"threadId": thread_id, "turn": turn}})
        result = {"turn": turn}
    elif method == "thread/unsubscribe":
        assert thread_id is not None and params["threadId"] == thread_id
        with Path("unsubscribed").open("a") as stopped:
            stopped.write(thread_id + "\n")
        thread_id = None
        result = {"status": "unsubscribed"}
    else:
        raise AssertionError(method)
    send({"id": msg["id"], "result": result})
""")
            mock.chmod(0o700)
            async with AsyncExitStack() as stack:
                broker = await asyncio.create_subprocess_exec(
                    *BROKER, "serve", "--port", "0", "--keys", str(keys), "--coordinator", self.coordinator,
                    "--database-url-file", str(database.file),
                    stdout=asyncio.subprocess.PIPE)
                stack.push_async_callback(stop, broker)
                line = (await asyncio.wait_for(broker.stdout.readline(), 5)).decode().strip()
                self.assertTrue(line.startswith("Listening on "), line)
                url = "http://" + line.removeprefix("Listening on ")
                lead = await Peer.launch(self.coordinator, url, files[self.coordinator], stack)
                claude = await Peer.launch("C", url, files["C"], stack)
                # The Codex worker B starts later, so it is offline now: queuing its tickets takes force.
                for name, actor in (("already-running", "B"), ("codex-review", "B"),
                                    ("codex-error", "B"), ("claude-task", "C")):
                    await lead.tool("assign_task", id=name, worker=actor, body="Review documentation",
                                    **({"force": True} if actor == "B" else {}))
                http = await stack.enter_async_context(aiohttp.ClientSession())
                async with http.post(url + "/v1/tools/claim_task", json={"id": "already-running"},
                                     headers={"Authorization": "Bearer " + files["B"].read_text().strip(),
                                              "X-Ticket-Session": str(uuid.uuid4())}) as reply:
                    self.assertTrue((await reply.json())["claimed_now"])
                # That call pinned B to its own session; the worker process brings a new one. The
                # reset fails the ticket the replaced session was running, and the coordinator hears at once.
                await reset_sessions(url, files[self.coordinator].read_text().strip(), "B")
                self.assertEqual((await lead.event())["ticket_id"], "already-running")
                (root / "B.thread").write_text("legacy-thread\n")
                worker = await asyncio.create_subprocess_exec(
                    BUN, str(Path(__file__).with_name("ts") / "codex-worker.ts"),
                    "--actor", "B", "--broker", url, "--token-file", str(files["B"]),
                    "--cwd", str(root), "--codex", str(mock), "--timeout", "10",
                    "--thread-file", str(root / "B.thread"),
                    # Its own CODEX_HOME and account: never the machine's ~/.codex.
                    env={**os.environ, "CODEX_HOME": str(root / "codex-home"), "TICKET_ACCOUNT": "b@example.test"})
                stack.push_async_callback(stop, worker)
                self.assertEqual((await claude.event())["ticket_id"], "claude-task")
                for expected in ("codex-review", "codex-error"):
                    self.assertEqual((await lead.event())["ticket_id"], expected)
                self.assertEqual((await lead.tool("get_task", id="codex-review"))["result"], "Review complete")
                self.assertEqual((await lead.tool("get_task", id="codex-error"))["status"], "failed")
                orphan = await lead.tool("get_task", id="already-running")
                self.assertEqual(orphan["status"], "failed")
                self.assertTrue(orphan["result"].startswith("Session reset by operator"), orphan["result"])
                self.assertEqual((root / "runs").read_text().splitlines(),
                                 ["test-thread-1 codex-review", "test-thread-2 codex-error"])
                # The same App Server opens and unsubscribes one ephemeral thread per ticket.
                starts = (root / "starts").read_text().splitlines()
                self.assertEqual(starts, ["test-thread-1", "test-thread-2"])
                self.assertEqual((root / "unsubscribed").read_text().splitlines(), starts)
                self.assertFalse((root / "B.thread").exists())

    async def check_file_leases(self, lead, holder, other_actor, url, coordinator_token, *, code_mode=False):
        async def tool(name, **args):
            if not code_mode:
                return await lead.tool(name, **args)
            batch = await lead.tool("execute", code=f"ticket.call({json.dumps(name)}, {json.dumps(args)})")
            return batch["results"][0]["result"]

        held_id = "lease-holder"
        followup_id = "lease-followup"
        held_paths = ["ts/x/**"]
        followup = {"id": followup_id, "worker": other_actor, "body": "Edit a held file", "paths": ["ts/x/y.ts"]}
        held = await tool("assign_task", id=held_id, worker="B", body="Work in ts/x", paths=held_paths)
        self.assertEqual((held["id"], held["worker"], held["paths"]), (held_id, "B", held_paths))
        error_text = f"paths leased by B ({held_id})"
        with self.assertRaisesRegex(ValueError, r"409: paths leased by B \(lease-holder\)"):
            await tool("assign_task", **followup)

        # The stdio watcher relays the error text. The dashboard route exposes the same conflict
        # as JSON, so check its structured fields while the original lease is still active.
        async with aiohttp.ClientSession() as http:
            async with http.post(url + "/api/session", json={"token": coordinator_token},
                                 headers={"X-Ticket-Dashboard": "1"}) as res:
                self.assertEqual(res.status, 200)
                cookie = res.headers["Set-Cookie"].split(";")[0]
            async with http.post(url + "/api/tickets", json=followup,
                                 headers={"Cookie": cookie, "X-Ticket-Dashboard": "1"}) as res:
                self.assertEqual(res.status, 409)
                conflict = await res.json()
        self.assertEqual(conflict["error"], error_text)
        self.assertEqual(conflict["conflicts"], [
            {"actor": "B", "ticket": held_id, "paths": held_paths, "status": "queued"},
        ])
        self.assertIsInstance(conflict["suggestion"], str)
        self.assertTrue(conflict["suggestion"].strip())

        plain = await tool("assign_task", id="lease-no-paths", worker=other_actor, body="No files")
        self.assertIsNone(plain["paths"])
        same_holder = await tool("assign_task", **{**followup, "worker": "B"})
        self.assertEqual((same_holder["id"], same_holder["worker"], same_holder["paths"]),
                         (followup_id, "B", followup["paths"]))

        released = await tool("release_lease", id=held_id)
        self.assertTrue(released["released"])
        self.assertFalse(released["lease"]["active"])
        self.assertEqual(released["lease"]["reason"], "released")

        # The follow-up has its own lease. It stays held until the coordinator acknowledges it.
        self.assertTrue((await holder.tool("claim_task", id=followup_id))["claimed_now"])
        await holder.tool("finish_task", id=followup_id, status="done", result="Edited")
        workers = (await tool("list_workers"))["workers"]
        leases = next(worker["leases"] for worker in workers if worker["id"] == "B")
        self.assertEqual([(lease["ticket"], lease["paths"], lease["status"]) for lease in leases],
                         [(followup_id, followup["paths"], "done")])
        self.assertTrue((await tool("ack_result", id=followup_id))["acknowledged"])
        workers = (await tool("list_workers"))["workers"]
        self.assertEqual(next(worker["leases"] for worker in workers if worker["id"] == "B"), [])

        transferred = await tool("assign_task", **{**followup, "id": "lease-transferred"})
        self.assertEqual((transferred["id"], transferred["worker"], transferred["paths"]),
                         ("lease-transferred", other_actor, followup["paths"]))

    async def test_coordinator_workers(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            coordinator = self.coordinator
            files = write_keys(root / "keys", coordinator, WORKERS)
            keys = {a: f.read_text().strip() for a, f in files.items()}
            path = root / "test.sqlite3"
            database = TestDatabase(root)
            self.addCleanup(database.drop)

            # Schema and ticket from the original Python release, migrated into PostgreSQL.
            with sqlite3.connect(path) as db:
                db.execute("""CREATE TABLE tickets (
                    id TEXT PRIMARY KEY, worker TEXT NOT NULL, body TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'queued', result TEXT,
                    acknowledged INTEGER NOT NULL DEFAULT 0)""")
                db.execute("INSERT INTO tickets(id,worker,body) VALUES ('legacy','C','Existing ticket')")
            db.close()
            subprocess.run([*BROKER, "migrate-sqlite", "--db", str(path), "--database-url-file", str(database.file)],
                           check=True, stdout=subprocess.DEVNULL)

            async def serve(stack):
                process = await asyncio.create_subprocess_exec(
                    *BROKER, "serve", "--keys", str(root / "keys"), "--coordinator", coordinator,
                    "--database-url-file", str(database.file),
                    "--port", "0", stdout=asyncio.subprocess.PIPE)
                stack.push_async_callback(stop, process)
                line = (await asyncio.wait_for(process.stdout.readline(), 5)).decode().strip()
                self.assertTrue(line.startswith("Listening on "), line)
                return "http://" + line.removeprefix("Listening on ")

            async with AsyncExitStack() as stack:
                url = await serve(stack)
                a, b = await asyncio.gather(*(Peer.launch(actor, url, files[actor], stack) for actor in (coordinator, "B")))
                self.assertEqual({x["name"] for x in (await b.rpc("tools/list", {}))["tools"]},
                                 {"list_tasks","get_task","claim_task","finish_task","reply","ci_status"})
                await a.tool("assign_task", id="one", worker="B", body="Review document")
                self.assertEqual((await b.event())["ticket_id"], "one")
                # C has not started yet (offline): the first assignment needs force; the retry answers as before.
                with self.assertRaisesRegex(ValueError, "409: worker unavailable: offline"):
                    await a.tool("assign_task", id="two", worker="C", body="Summarize text")
                await a.tool("assign_task", id="two", worker="C", body="Summarize text", force=True)
                await a.tool("assign_task", id="two", worker="C", body="Summarize text")
                with self.assertRaisesRegex(ValueError, "409"):
                    await a.tool("assign_task", id="two", worker="B", body="Something else")
                c = await Peer.launch("C", url, files["C"], stack)
                self.assertEqual((await c.event())["ticket_id"], "legacy")
                self.assertEqual((await c.event())["ticket_id"], "two")
                workers = (await a.tool("list_workers"))["workers"]
                self.assertEqual({w["id"] for w in workers}, set(WORKERS))
                self.assertFalse(next(w["online"] for w in workers if w["id"] == "docs-3"))
                with self.assertRaisesRegex(ValueError, "400"):
                    await a.tool("assign_task", id="unknown", worker="missing", body="Unknown")
                extra = await Peer.launch("docs-3", url, files["docs-3"], stack)
                await a.tool("assign_task", id="three", worker="docs-3", body="Read documentation")
                self.assertEqual((await extra.event())["ticket_id"], "three")
                self.assertTrue((await extra.tool("claim_task", id="three"))["claimed_now"])
                with self.assertRaisesRegex(ValueError, "404"):
                    await c.tool("get_task", id="one")
                claims = await asyncio.gather(b.tool("claim_task", id="one"), b.tool("claim_task", id="one"))
                self.assertEqual(sorted(x["claimed_now"] for x in claims), [False, True])
                self.assertEqual(next(x["body"] for x in claims if x["claimed_now"]), "Review document")
                await c.tool("claim_task", id="two")
                await c.tool("finish_task", id="two", status="failed", result="Missing input")
                self.assertEqual((await a.event())["ticket_id"], "two")
                with self.assertRaisesRegex(ValueError, "409"):
                    await c.tool("finish_task", id="two", status="done", result="Overwrite")
                async with aiohttp.ClientSession() as http:
                    async with http.post(url+"/v1/tools/list_tasks", json={}) as res:
                        self.assertEqual(res.status, 401)
                    async with http.post(url+"/v1/tools/assign_task", json={"id":"x"},
                            headers={"Authorization": "Bearer "+keys["review-4"],
                                     "X-Ticket-Session": str(uuid.uuid4())}) as res:
                        self.assertEqual(res.status, 403)
                    async with http.post(url+"/v1/tools/list_tasks", json={},
                            headers={"Authorization": "Bearer "+keys["review-4"]}) as res:
                        self.assertEqual(res.status, 400)
                    # B is pinned to its watcher's session: another session is refused.
                    with self.assertRaises(aiohttp.WSServerHandshakeError) as caught:
                        await http.ws_connect(url+"/v1/events", headers={"Authorization": "Bearer "+keys["B"],
                                                                         "X-Ticket-Session": str(uuid.uuid4())})
                    self.assertEqual(caught.exception.status, 409)
                await reset_sessions(url, keys[coordinator], "review-4")
                if not CODE_MODE:
                    await self.check_file_leases(a, b, "C", url, keys[coordinator])

            # A new broker and new stdio processes, using only the database left behind.
            async with AsyncExitStack() as stack:
                url = await serve(stack)
                # Pins survive restarts; the new processes have new sessions, so the owner resets them.
                # B's old session was running "one": the reset fails it, since that session is gone.
                await reset_sessions(url, keys[coordinator], coordinator, "B")
                a, b = await asyncio.gather(*(Peer.launch(actor, url, files[actor], stack) for actor in (coordinator, "B")))
                self.assertEqual([(await a.event())["ticket_id"] for _ in range(2)], ["one", "two"])
                self.assertEqual((await a.tool("get_task", id="two"))["result"], "Missing input")
                await a.tool("ack_result", id="two")
                one = await a.tool("get_task", id="one")
                self.assertEqual(one["status"], "failed")
                self.assertTrue(one["result"].startswith("Session reset by operator"), one["result"])
                with self.assertRaisesRegex(ValueError, "409"):
                    await b.tool("finish_task", id="one", status="done", result="Reviewed")
                await a.tool("ack_result", id="one")
                tickets = {t["id"]: t for t in (await a.tool("list_tasks"))["tasks"]}
                self.assertTrue(tickets["one"]["acknowledged"] and tickets["two"]["acknowledged"])
                self.assertEqual(tickets["three"]["status"], "running")
                self.assertEqual(tickets["legacy"]["status"], "queued")
                if CODE_MODE:
                    await a.close()
                    await reset_sessions(url, keys[coordinator], coordinator)
                    lead = await Peer.launch(coordinator, url, files[coordinator], stack, code_mode=True)
                    worker = await Peer.launch("review-4", url, files["review-4"], stack, code_mode=True)
                    tools = await worker.rpc("tools/list", {})
                    self.assertEqual({tool["name"] for tool in tools["tools"]}, {"search_tools", "execute"})
                    self.assertEqual((await worker.tool("search_tools", query="assign_task"))["operations"], [])
                    with self.assertRaisesRegex(ValueError, "400"):
                        await worker.tool("execute", code='ticket.call("assign_task", {})')
                    with self.assertRaisesRegex(ValueError, "400"):
                        await lead.tool("execute", code='ticket.call("assign_task", {id:"rollback",worker:"review-4",body:"x"}); throw 1;')
                    with self.assertRaisesRegex(ValueError, "404"):
                        await lead.tool("execute", code='ticket.call("get_task", {id:"rollback"})')
                    with self.assertRaisesRegex(ValueError, "400"):
                        await lead.tool("execute", code='while (true) {}')
                    with self.assertRaisesRegex(ValueError, "400"):
                        await lead.tool("execute", code=(
                            'ticket.call("assign_task", {id:"async",worker:"review-4",body:"x"});'
                            'Promise.resolve().then(() => ticket.call("list_tasks"));'))
                    with self.assertRaisesRegex(ValueError, "404"):
                        await lead.tool("execute", code='ticket.call("get_task", {id:"async"})')
                    result = await lead.tool("execute", code=(
                        'if (typeof fetch !== "undefined" || typeof process !== "undefined") throw 1;'
                        'for (let i=0;i<2;i++) ticket.call("assign_task",{id:"code-"+i,worker:"review-4",body:"x"});'))
                    self.assertEqual(len(result["results"]), 2)
                    self.assertEqual([(await worker.event())["ticket_id"] for _ in range(2)], ["code-0", "code-1"])
                    result = await worker.tool("execute", code=(
                        'const task=ticket.call("claim_task",{id:"code-0"});'
                        'if (task.claimed_now) ticket.call("finish_task",{id:"code-0",status:"done",result:task.body});'))
                    self.assertEqual(result["results"][1]["result"]["result"], "x")
                    self.assertEqual((await lead.event())["ticket_id"], "code-0")
                    await self.check_file_leases(lead, b, "review-4", url, keys[coordinator], code_mode=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--coordinator", default=DEFAULT_COORDINATOR,
                        type=lambda value: coordinator_id(value, WORKERS),
                        help=f"broker coordinator actor ID (default: {DEFAULT_COORDINATOR})")
    args, remaining = parser.parse_known_args()
    RoundTrip.coordinator = args.coordinator
    unittest.main(argv=[sys.argv[0], *remaining], verbosity=2)
