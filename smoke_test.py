"""Exercise the actual MCP stdio processes, WebSocket delivery and SQLite recovery."""
import asyncio
import json
import sys
import tempfile
import os
import sqlite3
import subprocess
import unittest
from contextlib import AsyncExitStack
from pathlib import Path

import aiohttp
BROKER = os.getenv("TICKET_BROKER_BIN", str(Path(__file__).resolve().parent / "target/release/ticket-broker"))
ACTORS = ("A", "B", "C", "docs-3", "review-4")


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
    async def launch(cls, actor, url, keyfile, stack):
        process = await asyncio.create_subprocess_exec(
            sys.executable, str(Path(__file__).with_name("channel.py")), "--actor", actor,
            "--broker", url, "--token-file", str(keyfile),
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


class RoundTrip(unittest.IsolatedAsyncioTestCase):
    async def test_coordinator_workers(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            args = [BROKER, "init", "--keys", str(root / "keys")]
            for worker in ACTORS[1:]:
                args.extend(("--worker", worker))
            subprocess.run(args, check=True)
            files = {actor: root / "keys" / f"{actor}.token" for actor in ACTORS}
            keys = {a: f.read_text().strip() for a, f in files.items()}
            path = root / "test.sqlite3"

            # Schema and ticket from the original Python release.
            with sqlite3.connect(path) as db:
                db.execute("""CREATE TABLE tickets (
                    id TEXT PRIMARY KEY, worker TEXT NOT NULL, body TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'queued', result TEXT,
                    acknowledged INTEGER NOT NULL DEFAULT 0)""")
                db.execute("INSERT INTO tickets(id,worker,body) VALUES ('legacy','C','Existing ticket')")

            async def serve(stack):
                process = await asyncio.create_subprocess_exec(
                    BROKER, "serve", "--keys", str(root / "keys"), "--db", str(path),
                    "--port", "0", stdout=asyncio.subprocess.PIPE)
                stack.push_async_callback(stop, process)
                line = (await asyncio.wait_for(process.stdout.readline(), 5)).decode().strip()
                self.assertTrue(line.startswith("Listening on "), line)
                return "http://" + line.removeprefix("Listening on ")

            async with AsyncExitStack() as stack:
                url = await serve(stack)
                a, b = await asyncio.gather(*(Peer.launch(role, url, files[role], stack) for role in ("A", "B")))
                self.assertEqual({x["name"] for x in (await b.rpc("tools/list", {}))["tools"]},
                                 {"list_tasks","get_task","claim_task","finish_task"})
                await a.tool("assign_task", id="one", worker="B", body="Review document")
                self.assertEqual((await b.event())["ticket_id"], "one")
                await a.tool("assign_task", id="two", worker="C", body="Summarize text")
                await a.tool("assign_task", id="two", worker="C", body="Summarize text")
                with self.assertRaisesRegex(ValueError, "409"):
                    await a.tool("assign_task", id="two", worker="B", body="Something else")
                c = await Peer.launch("C", url, files["C"], stack)
                self.assertEqual((await c.event())["ticket_id"], "legacy")
                self.assertEqual((await c.event())["ticket_id"], "two")
                workers = (await a.tool("list_workers"))["workers"]
                self.assertEqual({w["id"] for w in workers}, set(ACTORS[1:]))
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
                            headers={"Authorization": "Bearer "+keys["B"]}) as res:
                        self.assertEqual(res.status, 403)
                    with self.assertRaises(aiohttp.WSServerHandshakeError) as caught:
                        await http.ws_connect(url+"/v1/events", headers={"Authorization": "Bearer "+keys["B"]})
                    self.assertEqual(caught.exception.status, 409)

            # A new broker and new stdio processes, using only the database left on disk.
            async with AsyncExitStack() as stack:
                url = await serve(stack)
                a, b = await asyncio.gather(*(Peer.launch(role, url, files[role], stack) for role in ("A","B")))
                self.assertEqual((await b.event())["event"], "recover")
                self.assertEqual((await a.event())["ticket_id"], "two")
                self.assertEqual((await a.tool("get_task", id="two"))["result"], "Missing input")
                await a.tool("ack_result", id="two")
                await b.tool("finish_task", id="one", status="done", result="Reviewed")
                await b.tool("finish_task", id="one", status="done", result="Reviewed")
                self.assertEqual((await a.event())["ticket_id"], "one")
                await a.tool("ack_result", id="one")
                tickets = {t["id"]: t for t in (await a.tool("list_tasks"))["tasks"]}
                self.assertTrue(tickets["one"]["acknowledged"] and tickets["two"]["acknowledged"])
                self.assertEqual(tickets["three"]["status"], "running")
                self.assertEqual(tickets["legacy"]["status"], "queued")


if __name__ == "__main__":
    unittest.main(verbosity=2)
