"""Consume broker tickets and run them in a local Codex App Server."""

import argparse
import asyncio
import json
import logging
import os
import shutil
import signal
from collections import deque
from contextlib import AsyncExitStack, suppress
from pathlib import Path

import aiohttp

from oauth import TokenSource
from worker_config import add_broker_options, broker_options

log = logging.getLogger("ticket-codex")
TURN_EVENTS = {"turn/completed", "item/completed"}


class AppServerError(RuntimeError):
    pass


class AppServer:
    def __init__(self, process):
        self.process = process
        self.request_id = 0
        self.events = deque()

    async def send(self, message):
        # App Server uses one JSON-RPC message per line.
        self.process.stdin.write((json.dumps(message) + "\n").encode())
        await self.process.stdin.drain()

    async def receive(self):
        while line := await self.process.stdout.readline():
            try:
                message = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(message, dict):
                continue
            if "id" in message and "method" in message:
                # This unattended adapter does not grant approvals or supply interactive input.
                await self.send({"id": message["id"], "error": {"code": -32601,
                                  "message": "Interactive client requests are unavailable"}})
                continue
            return message
        raise AppServerError("Codex App Server exited before the turn completed")

    async def call(self, method, params):
        self.request_id += 1
        await self.send({"id": self.request_id, "method": method, "params": params})
        while True:
            message = await self.receive()
            if message.get("id") == self.request_id:
                if "error" in message:
                    raise AppServerError(f"{method}: {message['error'].get('message', 'request failed')}")
                return message["result"]
            if message.get("method") in TURN_EVENTS:
                self.events.append(message)

    async def initialize(self):
        await self.call("initialize", {"clientInfo": {"name": "ticket-channel", "version": "0.1.0"}})
        await self.send({"method": "initialized", "params": {}})

    async def run_ticket(self, ticket_id, body, workdir):
        await self.initialize()
        info = await self.call("thread/start", {
            "cwd": str(workdir), "approvalPolicy": "never", "sandbox": "workspace-write",
            "developerInstructions": (
                "Handle the broker ticket in the assigned workspace. Keep changes scoped to the ticket. "
                "If blocked or clarification is needed, start your final answer with BLOCKED: and explain why. "
                "Report what you changed and the verification performed in a concise final answer."
            ),
        })
        thread = info["thread"]["id"]
        log.info("Running ticket %s in Codex thread %s", ticket_id, thread)
        info = await self.call("turn/start", {
            "threadId": thread, "cwd": str(workdir), "approvalPolicy": "never",
            "sandboxPolicy": {"type": "workspaceWrite", "networkAccess": False,
                              "writableRoots": [str(workdir)], "excludeSlashTmp": True,
                              "excludeTmpdirEnvVar": True},
            "input": [{"type": "text", "text": f"Ticket {ticket_id}\n\n{body}"}],
        })
        turn = info["turn"]["id"]
        answer = ""
        while True:
            message = self.events.popleft() if self.events else await self.receive()
            method, params = message.get("method"), message.get("params", {})
            if params.get("threadId") != thread:
                continue
            if method == "item/completed" and params.get("turnId") == turn:
                item = params["item"]
                if item.get("type") == "agentMessage" and item.get("phase") != "commentary":
                    answer = item["text"]
            if method == "turn/completed" and params["turn"]["id"] == turn:
                result = params["turn"]
                if result["status"] != "completed":
                    reason = (result.get("error") or {}).get("message") or result["status"]
                    return "failed", f"Codex turn {turn} in thread {thread}: {reason}"
                if not answer.strip():
                    return "failed", f"Codex completed thread {thread} without a final response."
                return ("failed" if answer.lstrip().startswith("BLOCKED:") else "done"), answer


async def stop_app_server(process):
    process.stdin.close()
    with suppress(BrokenPipeError, ConnectionError):
        await process.stdin.wait_closed()
    try:
        await asyncio.wait_for(process.communicate(), 3)
    except TimeoutError:
        with suppress(ProcessLookupError):
            process.kill()
        await process.communicate()


async def execute_ticket(command, workdir, timeout, ticket_id, body):
    try:
        process = await asyncio.create_subprocess_exec(
            command, "app-server", "--listen", "stdio://",
            cwd=workdir, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            limit=8 * 1024 * 1024,
            env={name: value for name, value in os.environ.items() if not name.startswith("TICKET_")},
        )
        try:
            return await asyncio.wait_for(AppServer(process).run_ticket(ticket_id, body, workdir), timeout)
        finally:
            await stop_app_server(process)
    except TimeoutError:
        return "failed", f"Codex timed out after {timeout:g} seconds. Inspect the workspace before retrying."
    except (OSError, ValueError, KeyError, AppServerError) as error:
        return "failed", f"Codex App Server error: {error}"


class BrokerError(RuntimeError):
    def __init__(self, status):
        self.status = status
        super().__init__(f"Broker returned HTTP {status}")


class CodexWorker:
    def __init__(self, args, base, key, http, token_source):
        self.args, self.base, self.key, self.http = args, base, key, http
        self.token_source = token_source
        self.queue = asyncio.Queue(maxsize=128)
        self.pending = set()

    async def headers(self):
        token = await self.token_source.get() if self.token_source else self.key
        return {"Authorization": f"Bearer {token}", "X-Ticket-Actor": self.args.actor}

    def invalidate(self, headers):
        if self.token_source:
            self.token_source.invalidate(headers["Authorization"].removeprefix("Bearer "))

    async def operation(self, name, payload):
        headers = await self.headers()
        async with self.http.post(f"{self.base}/v1/tools/{name}", json=payload,
                                  headers=headers, allow_redirects=False) as response:
            if response.status == 401:
                self.invalidate(headers)
            if response.status != 200:
                raise BrokerError(response.status)
            return await response.json()

    async def listen(self):
        delay = 1
        while True:
            try:
                headers = await self.headers()
                async with self.http.ws_connect(f"{self.base}/v1/events", heartbeat=20, headers=headers) as ws:
                    delay = 1
                    log.info("Connected as %s", self.args.actor)
                    async for message in ws:
                        if message.type != aiohttp.WSMsgType.TEXT:
                            break
                        event = message.json()
                        ticket_id = event["id"]
                        if event.get("worker") != self.args.actor or ticket_id in self.pending:
                            continue
                        if event["kind"] == "assigned":
                            self.pending.add(ticket_id)
                            await self.queue.put(ticket_id)
                        elif event["kind"] == "recover":
                            log.warning("Ticket %s was already claimed. Inspect the previous run before retrying.", ticket_id)
            except aiohttp.WSServerHandshakeError as error:
                if error.status == 401:
                    self.invalidate(headers)
                log.warning("Broker connection returned HTTP %s", error.status)
            except (aiohttp.ClientError, TimeoutError, OSError, ValueError, KeyError) as error:
                log.warning("Broker connection interrupted (%s)", type(error).__name__)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 20)

    async def request_with_retry(self, operation, payload):
        delay = 1
        while True:
            try:
                return await self.operation(operation, payload)
            except BrokerError as error:
                if error.status not in (408, 429) and error.status < 500:
                    if error.status != 401 or not self.token_source:
                        raise
            except (aiohttp.ClientError, OSError, ValueError, TimeoutError) as error:
                log.warning("%s for %s interrupted (%s)", operation, payload["id"], type(error).__name__)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 20)

    async def work(self):
        while True:
            ticket_id = await self.queue.get()
            try:
                claim = await self.request_with_retry("claim_task", {"id": ticket_id})
                if not claim["claimed_now"]:
                    log.warning("Ticket %s was already claimed or finished", ticket_id)
                    continue
                status, result = await execute_ticket(self.args.codex, self.args.cwd,
                                                      self.args.timeout, ticket_id, claim["body"])
                await self.request_with_retry("finish_task", {
                    "id": ticket_id, "status": status, "result": result.strip()[:12000],
                })
                log.info("Reported ticket %s as %s", ticket_id, status)
            except BrokerError as error:
                log.error("Ticket %s: %s", ticket_id, error)
            finally:
                self.pending.discard(ticket_id)
                self.queue.task_done()


async def run(args, base, key, oauth):
    async with AsyncExitStack() as stack:
        timeout = aiohttp.ClientTimeout(total=15)
        connector = aiohttp.UnixConnector(path=str(args.socket)) if args.socket else None
        http = await stack.enter_async_context(aiohttp.ClientSession(connector=connector, timeout=timeout))
        tokens = None
        if oauth:
            issuer = await stack.enter_async_context(aiohttp.ClientSession(timeout=timeout)) if args.socket else http
            tokens = TokenSource(issuer, oauth)
        worker = CodexWorker(args, base, key, http, tokens)
        listener = asyncio.create_task(worker.listen())
        processor = asyncio.create_task(worker.work())
        loop = asyncio.get_running_loop()
        if os.name != "nt":
            loop.add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
        try:
            await asyncio.gather(listener, processor)
        finally:
            if os.name != "nt":
                loop.remove_signal_handler(signal.SIGTERM)
            for task in (listener, processor):
                task.cancel()
            await asyncio.gather(listener, processor, return_exceptions=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    add_broker_options(parser)
    parser.add_argument("--cwd", required=True, type=Path, help="Project or worktree for this worker")
    parser.add_argument("--codex", default="codex", help="Path to the Codex CLI")
    parser.add_argument("--timeout", type=float, default=1800, help="Maximum seconds per Codex turn")
    args = parser.parse_args()
    if args.actor == "A":
        parser.error("This adapter runs a worker. Use a registered worker ID such as B.")
    executable = shutil.which(args.codex)
    if not args.cwd.is_dir() or not 0 < args.timeout < float("inf") or not executable:
        parser.error("Provide an existing --cwd, a valid timeout and an installed Codex CLI")
    args.codex = os.path.abspath(executable)
    args.cwd = args.cwd.resolve()
    base, key, oauth = broker_options(parser, args)
    logging.basicConfig(level=logging.INFO, format="[%(name)s] %(message)s")
    try:
        asyncio.run(run(args, base, key, oauth))
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
