"""Compare the brokers over the same MCP stdio watchers and ticket fixture.

The TypeScript broker needs TEST_DATABASE_URL to create a throwaway PostgreSQL database.
"""
import argparse
import asyncio
import json
import sqlite3
import statistics
import subprocess
import tempfile
import time
from contextlib import AsyncExitStack
from pathlib import Path

from smoke_test import DEFAULT_COORDINATOR, Peer, TestDatabase, coordinator_id, stop, write_keys

ROOT = Path(__file__).resolve().parent
WORKERS = ("B", "C", "D", "E")


def seed(path):
    with sqlite3.connect(path) as conn:
        conn.execute("""CREATE TABLE tickets (
            id TEXT PRIMARY KEY, worker TEXT NOT NULL, body TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued', result TEXT,
            acknowledged INTEGER NOT NULL DEFAULT 0)""")
        conn.executemany("INSERT INTO tickets VALUES (?, 'B', 'old', 'done', 'finished', 1)",
                         ((f"old-{i}",) for i in range(100_000)))


async def scenario(command, mode, fanout, iterations, coordinator, *, postgres):
    code_mode = mode == "code"
    with tempfile.TemporaryDirectory() as folder:
        async with AsyncExitStack() as stack:
            directory = Path(folder)
            path = directory / "tickets.sqlite3"
            keys = directory / "keys"
            seed(path)
            files = write_keys(keys, coordinator, WORKERS)
            if postgres:
                database = TestDatabase(directory, bun=command[0])
                stack.callback(database.drop)
                database_args = ["--database-url-file", str(database.file)]
                subprocess.run([*command, "migrate-sqlite", "--db", str(path), *database_args],
                               check=True, stdout=subprocess.DEVNULL)
                serve_args = ["--coordinator", coordinator, *database_args]
            else:
                serve_args = ["--db", str(path)]
            process = await asyncio.create_subprocess_exec(
                *command, "serve", "--port", "0", "--keys", str(keys), *serve_args,
                stdout=asyncio.subprocess.PIPE)
            stack.push_async_callback(stop, process)
            line = (await asyncio.wait_for(process.stdout.readline(), 10)).decode().strip()
            if not line.startswith("Listening on "):
                raise RuntimeError("Broker did not start")
            url = "http://" + line.removeprefix("Listening on ")
            lead = await Peer.launch(coordinator, url, files[coordinator], stack, code_mode=code_mode)
            workers = {actor: await Peer.launch(actor, url, files[actor], stack) for actor in WORKERS}

            async def coordinator_request(tool, payload):
                if code_mode:
                    result = await lead.tool("execute", code=f"ticket.call({json.dumps(tool)}, {json.dumps(payload)});")
                    return result["results"][0]["result"]
                return await lead.tool(tool, **payload)

            async def wait_for_workers():
                for _ in range(100):
                    result = await coordinator_request("list_workers", {})
                    if all(row["online"] for row in result["workers"]):
                        return
                    await asyncio.sleep(.01)
                raise RuntimeError("Not all workers connected")

            await wait_for_workers()
            samples = []
            for i in range(iterations + 12):
                tickets = [{"id": f"bench-{i}-{j}", "worker": WORKERS[j % len(WORKERS)], "body": "check"}
                           for j in range(fanout)]
                if code_mode:
                    source = f'for (const task of {json.dumps(tickets)}) ticket.call("assign_task", task);'
                start = time.perf_counter()
                if code_mode:
                    await lead.tool("execute", code=source)
                elif mode == "parallel":
                    await asyncio.gather(*(lead.tool("assign_task", **task) for task in tickets))
                else:
                    for task in tickets:
                        await lead.tool("assign_task", **task)

                async def check_worker(name, peer):
                    expected = [t["id"] for t in tickets if t["worker"] == name]
                    received = [(await peer.event())["ticket_id"] for _ in expected]
                    assert sorted(received) == sorted(expected)

                await asyncio.gather(*(check_worker(n, p) for n, p in workers.items()))
                elapsed = (time.perf_counter() - start) * 1000
                if i >= 12:
                    samples.append(elapsed)
                for t in tickets:
                    peer = workers[t["worker"]]
                    await peer.tool("claim_task", id=t["id"])
                    await peer.tool("finish_task", id=t["id"], status="done", result="ok")
                    assert (await lead.event())["ticket_id"] == t["id"]
                    await coordinator_request("ack_result", {"id": t["id"]})
            return samples


async def main(args):
    rust = [args.rust]
    typescript = [args.bun, str(ROOT / "ts/broker.ts")]
    include_rust = args.coordinator == DEFAULT_COORDINATOR
    if not include_rust:
        print(f"The Rust broker supports coordinator {DEFAULT_COORDINATOR}; running TypeScript workloads.", flush=True)
    for fanout in (1, 8):
        workloads = [
            ("TypeScript direct", typescript, "serial", True),
            ("TypeScript Code Mode", typescript, "code", True),
        ]
        if include_rust:
            workloads.insert(0, ("Rust direct", rust, "serial", False))
        if fanout > 1:
            if include_rust:
                workloads.append(("Rust direct parallel", rust, "parallel", False))
            workloads.append(("TypeScript direct parallel", typescript, "parallel", True))
        for name, command, mode, postgres in workloads:
            samples = await scenario(command, mode, fanout, args.samples, args.coordinator, postgres=postgres)
            print(f"{fanout} ticket(s) · {name:26s} · p50 {statistics.median(samples):6.2f} ms "
                  f"· p95 {statistics.quantiles(samples, n=20)[18]:6.2f} ms", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", default=str(ROOT / "target/release/ticket-broker"))
    parser.add_argument("--bun", default="bun")
    parser.add_argument("--samples", type=int, default=120)
    parser.add_argument("--coordinator", default=DEFAULT_COORDINATOR,
                        type=lambda value: coordinator_id(value, WORKERS),
                        help=f"broker coordinator actor ID (default: {DEFAULT_COORDINATOR})")
    args = parser.parse_args()
    if args.samples < 20:
        parser.error("--samples must be at least 20")
    asyncio.run(main(args))
