"""Tests for quota_probe.py and the watcher's merge, against a fake Anthropic API server.

Run: uv run --no-project --with-requirements requirements.txt python -m unittest quota_probe_test
(ts/quota-probe.test.ts runs it as part of `bun test`). No request leaves this machine.
"""
import asyncio
import json
import contextlib
import io
import os
import tempfile
import time
import unittest
from pathlib import Path

import aiohttp
from aiohttp import web

import quota_probe
from channel import merge_windows, status_line_headroom
from quota_probe import QuotaProbe, rejections, windows_from_headers

TOKEN = "sk-ant-oat01-test-secret-token-value"
FABLE_HEADERS = {
    "anthropic-ratelimit-unified-5h-utilization": "0.42",
    "anthropic-ratelimit-unified-5h-reset": "1796600000",
    "anthropic-ratelimit-unified-7d-utilization": "0.16",
    "anthropic-ratelimit-unified-7d-reset": "1796684400",
    "Anthropic-Ratelimit-Unified-7d_oi-Utilization": "0.01",
    "anthropic-ratelimit-unified-7d_oi-reset": "1796684400",
    "anthropic-ratelimit-unified-7d_oi-status": "allowed",
    "anthropic-ratelimit-unified-status": "allowed",
}
FABLE_WINDOW = {"id": "seven_day_fable", "label": "7 days · Fable", "used_percent": 1.0,
                "resets_at": "2026-12-07T23:00:00Z", "window_minutes": 10080}


class FakeApi:
    """Answers POST /v1/messages with the given status and headers and records each request."""

    def __init__(self):
        self.requests = []
        self.status = 200
        self.headers = dict(FABLE_HEADERS)
        self.runner = None
        self.url = ""

    async def handle(self, request):
        self.requests.append({"headers": dict(request.headers), "body": await request.json()})
        return web.json_response({"type": "message"} if self.status == 200 else {"type": "error"},
                                 status=self.status, headers=self.headers)

    async def __aenter__(self):
        app = web.Application()
        app.router.add_post("/v1/messages", self.handle)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        self.url = f"http://127.0.0.1:{port}/v1/messages"
        return self

    async def __aexit__(self, *exc):
        await self.runner.cleanup()


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class HeaderParsing(unittest.TestCase):
    def test_fable_claim_becomes_seven_day_fable(self):
        self.assertEqual(windows_from_headers(FABLE_HEADERS), [FABLE_WINDOW])

    def test_other_unknown_claims_get_generic_windows_after_fable(self):
        headers = {**FABLE_HEADERS,
                   "anthropic-ratelimit-unified-1d_newmodel-utilization": "0.5",
                   "anthropic-ratelimit-unified-1d_newmodel-reset": "junk",
                   "anthropic-ratelimit-unified-burst-utilization": "1.7",
                   "anthropic-ratelimit-unified-broken-utilization": "n/a",
                   "anthropic-ratelimit-unified-nan_claim-utilization": "nan"}
        self.assertEqual(windows_from_headers(headers), [
            FABLE_WINDOW,
            {"id": "unified_1d_newmodel", "label": "1d_newmodel", "used_percent": 50.0, "resets_at": None,
             "window_minutes": 1440},
            {"id": "unified_burst", "label": "burst", "used_percent": 100.0, "resets_at": None, "window_minutes": None},
        ])

    def test_long_claims_fit_the_contract(self):
        claim = "x" * 60
        [window] = windows_from_headers({f"anthropic-ratelimit-unified-{claim}-utilization": "0.123456"})
        self.assertEqual(len(window["id"]), 32)
        self.assertEqual(len(window["label"]), 40)
        self.assertEqual(window["used_percent"], 12.35)

    def test_status_line_claims_alone_give_nothing(self):
        self.assertEqual(windows_from_headers({k: v for k, v in FABLE_HEADERS.items() if "7d_oi" not in k.lower()}), [])


REJECTED_5H = {**FABLE_HEADERS, "anthropic-ratelimit-unified-5h-utilization": "1.0",
               "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-status": "rejected",
               "anthropic-ratelimit-unified-representative-claim": "five_hour"}
REJECTED_FABLE = {**FABLE_HEADERS, "anthropic-ratelimit-unified-7d_oi-utilization": "0.98",
                  "anthropic-ratelimit-unified-7d_oi-status": "rejected", "anthropic-ratelimit-unified-status": "rejected",
                  "anthropic-ratelimit-unified-representative-claim": "7d_oi"}


class Rejections(unittest.TestCase):
    def test_general_and_model_specific_claims(self):
        self.assertEqual(rejections(FABLE_HEADERS), ([], []))
        self.assertEqual(rejections(REJECTED_5H), (["5h"], []))
        self.assertEqual(rejections({"anthropic-ratelimit-unified-7d-status": "rejected"}), (["7d"], []))
        self.assertEqual(rejections(REJECTED_FABLE), ([], ["7d_oi"]))
        # The overall status counts as general unless a model-specific claim explains it.
        self.assertEqual(rejections({"anthropic-ratelimit-unified-status": "rejected"}), (["unified"], []))
        self.assertEqual(rejections({"anthropic-ratelimit-unified-status": "rejected",
                                     "anthropic-ratelimit-unified-representative-claim": "seven_day"}), (["7d"], []))
        self.assertEqual(rejections({"anthropic-ratelimit-unified-status": "rejected",
                                     "anthropic-ratelimit-unified-representative-claim": "7d_oi"}), ([], ["7d_oi"]))
        self.assertEqual(rejections({"anthropic-ratelimit-unified-5h-status": "allowed_warning"}), ([], []))

    def test_a_rejected_model_claim_reads_100_percent(self):
        self.assertEqual(windows_from_headers(REJECTED_FABLE), [{**FABLE_WINDOW, "used_percent": 100.0}])

    def test_status_line_headroom(self):
        body = lambda five, seven, at="2026-12-04T10:00:00Z": json.dumps({"observed_at": at, "windows": [
            {"id": "five_hour", "used_percent": five}, {"id": "seven_day", "used_percent": seven}]})
        self.assertTrue(status_line_headroom(body(40, 16), "2026-12-04T09:00:00Z"))
        self.assertFalse(status_line_headroom(body(100, 16), "2026-12-04T09:00:00Z"))
        self.assertFalse(status_line_headroom(body(40, 16, "2026-12-04T08:00:00Z"), "2026-12-04T09:00:00Z"))
        self.assertFalse(status_line_headroom(json.dumps({"observed_at": "2026-12-05T00:00:00Z", "windows": []}), "2026-12-04T09:00:00Z"))
        self.assertFalse(status_line_headroom(b"not json", "2026-12-04T09:00:00Z"))


class Merge(unittest.TestCase):
    def test_probe_windows_follow_the_status_line_windows(self):
        body = {"source": "claude-statusline", "windows": [{"id": "five_hour"}, {"id": "seven_day"}], "plan": None}
        merged = merge_windows(body, [FABLE_WINDOW])
        self.assertEqual([w["id"] for w in merged["windows"]], ["five_hour", "seven_day", "seven_day_fable"])
        self.assertEqual(body["windows"], [{"id": "five_hour"}, {"id": "seven_day"}])

    def test_at_most_four_windows_and_no_duplicate_ids(self):
        extra = [FABLE_WINDOW, {"id": "unified_a"}, {"id": "unified_b"}]
        merged = merge_windows({"windows": [{"id": "five_hour"}, {"id": "seven_day_fable"}]}, extra)
        self.assertEqual([w["id"] for w in merged["windows"]], ["five_hour", "seven_day_fable", "unified_a", "unified_b"])
        merged = merge_windows({"windows": [{"id": "a"}, {"id": "b"}, {"id": "c"}]}, extra)
        self.assertEqual([w["id"] for w in merged["windows"]], ["a", "b", "c", "seven_day_fable"])

    def test_no_probe_windows_leaves_the_body_alone(self):
        body = {"windows": None}
        self.assertIs(merge_windows(body, []), body)


class Probe(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.token_path = Path(self.dir.name) / "claude-oauth.token"
        self.stderr = io.StringIO()
        self.redirect = contextlib.redirect_stderr(self.stderr)
        self.redirect.__enter__()

    def tearDown(self):
        self.redirect.__exit__(None, None, None)
        self.dir.cleanup()
        self.assertNotIn(TOKEN, self.stderr.getvalue())

    def probe(self, url, interval=900, clock=None):
        return QuotaProbe(self.token_path, interval=interval, url=url, clock=clock or Clock(), timeout=5)

    async def test_sends_the_documented_request_and_keeps_the_windows(self):
        self.token_path.write_text(TOKEN + "\n")
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url)
            self.assertEqual(await probe.probe_once(http), 900)
        [request] = api.requests
        self.assertEqual(request["headers"]["Authorization"], f"Bearer {TOKEN}")
        self.assertEqual(request["headers"]["anthropic-beta"], "oauth-2025-04-20")
        self.assertEqual(request["headers"]["anthropic-version"], "2023-06-01")
        self.assertEqual(request["body"], {"model": "claude-fable-5-2", "max_tokens": 1,
                                           "system": "You are Claude Code, Anthropic's official CLI for Claude.",
                                           "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(probe.windows(), [FABLE_WINDOW])
        self.assertRegex(probe.observed_at, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertEqual(self.stderr.getvalue(), "")

    async def test_missing_or_empty_token_file_means_no_request_and_no_log(self):
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url)
            self.assertEqual(await probe.probe_once(http), 900)
            self.token_path.write_text("  \n")
            self.assertEqual(await probe.probe_once(http), 900)
        self.assertEqual(api.requests, [])
        self.assertEqual(probe.windows(), [])
        self.assertEqual(self.stderr.getvalue(), "")

    async def test_refresh_waits_until_the_last_probe_is_over_five_minutes_old(self):
        self.token_path.write_text(TOKEN)
        clock = Clock()
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url, clock=clock)
            await probe.probe_once(http)
            clock.now += 299
            await probe.refresh()
            self.assertEqual(len(api.requests), 1)
            clock.now += 2
            api.headers["Anthropic-Ratelimit-Unified-7d_oi-Utilization"] = "0.23"
            await probe.refresh()
            self.assertEqual(len(api.requests), 2)
            self.assertEqual(probe.windows()[0]["used_percent"], 23)

    async def test_refresh_respects_backoff_after_a_failed_probe(self):
        self.token_path.write_text(TOKEN)
        clock = Clock()
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url, clock=clock)
            api.status, api.headers = 429, {}
            self.assertEqual(await probe.probe_once(http), 1800)
            clock.now += 301
            await probe.refresh()
            self.assertEqual(len(api.requests), 1)
            clock.now += 1500
            await probe.refresh()
            self.assertEqual(len(api.requests), 2)

    async def test_a_malformed_token_file_is_reported_once_without_its_contents(self):
        self.token_path.write_text(f"{TOKEN} extra words\n")
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url)
            await probe.probe_once(http)
            await probe.probe_once(http)
        self.assertEqual(api.requests, [])
        self.assertEqual(self.stderr.getvalue().count("does not hold a single-line token"), 1)
        self.assertNotIn("extra words", self.stderr.getvalue())

    async def test_backs_off_on_401_403_429_and_resets_after_success(self):
        self.token_path.write_text(TOKEN)
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url)
            delays = []
            for status in (401, 403, 429, 200, 429):
                api.status = status
                delays.append(await probe.probe_once(http))
        self.assertEqual(delays, [1800, 3600, 7200, 900, 1800])
        log = self.stderr.getvalue().splitlines()
        self.assertEqual(log[:3], ["[ticket-channel] Fable probe: HTTP 401; next probe in 30 min",
                                   "[ticket-channel] Fable probe: HTTP 403; next probe in 1 h",
                                   "[ticket-channel] Fable probe: HTTP 429; next probe in 2 h"])
        self.assertEqual(len(log), 4)

    async def test_backoff_stops_at_six_hours(self):
        self.token_path.write_text(TOKEN)
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            api.status = 401
            probe = self.probe(api.url)
            delays = [await probe.probe_once(http) for _ in range(8)]
        self.assertEqual(delays, [1800, 3600, 7200, 14400, 21600, 21600, 21600, 21600])

    async def test_a_429_with_headers_still_updates_the_windows(self):
        self.token_path.write_text(TOKEN)
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            api.status = 429
            api.headers = {**FABLE_HEADERS, "anthropic-ratelimit-unified-7d_oi-utilization": "1.0",
                           "anthropic-ratelimit-unified-7d_oi-status": "rejected"}
            probe = self.probe(api.url)
            await probe.probe_once(http)
        self.assertEqual(probe.windows()[0]["used_percent"], 100.0)

    async def test_an_error_without_headers_keeps_the_last_windows(self):
        self.token_path.write_text(TOKEN)
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url)
            await probe.probe_once(http)
            api.status, api.headers = 500, {}
            await probe.probe_once(http)
        self.assertEqual(probe.windows(), [FABLE_WINDOW])

    async def test_network_errors_back_off_and_never_log_the_token(self):
        self.token_path.write_text(TOKEN)
        async with FakeApi() as api:
            url = api.url
        # The server is gone: the port refuses connections.
        async with aiohttp.ClientSession() as http:
            probe = self.probe(url)
            self.assertEqual(await probe.probe_once(http), 1800)
            self.assertEqual(await probe.probe_once(http), 3600)
        self.assertRegex(self.stderr.getvalue(), r"Fable probe: Client\w*Error; next probe in 30 min")
        self.assertEqual(probe.windows(), [])

    async def test_a_general_rejection_blocks_until_a_probe_shows_headroom(self):
        self.token_path.write_text(TOKEN)
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url)
            api.status, api.headers = 429, REJECTED_5H
            self.assertEqual(await probe.probe_once(http), 1800)
            blocked = probe.blocked_state()
            self.assertEqual(blocked, {"reason": "quota", "message": "Claude 5h limit reached", "since": blocked["since"]})
            self.assertRegex(blocked["since"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
            # Still rejected: same block, same since. A network error keeps it.
            await probe.probe_once(http)
            self.assertEqual(probe.blocked_state(), blocked)
            api.status, api.headers = 200, FABLE_HEADERS
            await probe.probe_once(http)
        self.assertIsNone(probe.blocked_state())

    async def test_a_fable_only_rejection_is_a_window_at_100_percent_not_a_block(self):
        self.token_path.write_text(TOKEN)
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            api.status, api.headers = 429, REJECTED_FABLE
            probe = self.probe(api.url)
            await probe.probe_once(http)
        self.assertIsNone(probe.blocked_state())
        self.assertEqual(probe.windows(), [{**FABLE_WINDOW, "used_percent": 100.0}])

    async def test_a_network_error_keeps_the_block_and_it_expires_with_the_result(self):
        self.token_path.write_text(TOKEN)
        clock = Clock()
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            api.status, api.headers = 429, REJECTED_5H
            probe = self.probe(api.url, clock=clock)
            await probe.probe_once(http)
            url = api.url
        probe.url = url
        async with aiohttp.ClientSession() as http:
            await probe.probe_once(http)
        self.assertEqual(probe.blocked_state()["message"], "Claude 5h limit reached")
        clock.now += 6 * 3600 + 1
        self.assertIsNone(probe.blocked_state())

    async def test_windows_are_dropped_after_six_hours(self):
        self.token_path.write_text(TOKEN)
        clock = Clock()
        async with FakeApi() as api, aiohttp.ClientSession() as http:
            probe = self.probe(api.url, clock=clock)
            await probe.probe_once(http)
        clock.now += 6 * 3600
        self.assertEqual(probe.windows(), [FABLE_WINDOW])
        clock.now += 1
        self.assertEqual(probe.windows(), [])

    async def test_run_probes_on_the_interval_until_stopped(self):
        self.token_path.write_text(TOKEN)
        async with FakeApi() as api:
            probe = self.probe(api.url, interval=0.05, clock=time.monotonic)
            stop = asyncio.Event()
            task = asyncio.create_task(probe.run(stop.is_set))
            while len(api.requests) < 3:
                await asyncio.sleep(0.02)
            stop.set()
            await asyncio.wait_for(task, 2)
        self.assertGreaterEqual(len(api.requests), 3)


class FromEnv(unittest.TestCase):
    def test_defaults(self):
        probe = QuotaProbe.from_env({})
        self.assertEqual((probe.interval, probe.model, probe.url), (900, "claude-fable-5-2", "https://api.anthropic.com/v1/messages"))
        self.assertEqual(probe.token_path, Path.home() / ".ticket-channel" / "claude-oauth.token")

    def test_overrides(self):
        probe = QuotaProbe.from_env({"TICKET_FABLE_PROBE_SECONDS": "60", "TICKET_FABLE_PROBE_MODEL": "claude-fable-6",
                                     "TICKET_CLAUDE_OAUTH_TOKEN_FILE": "/tmp/x.token",
                                     "TICKET_FABLE_PROBE_URL": "http://127.0.0.1:9/v1/messages"})
        self.assertEqual((probe.interval, probe.model, str(probe.token_path)), (60, "claude-fable-6", "/tmp/x.token"))

    def test_zero_disables_and_bad_values_fall_back(self):
        self.assertIsNone(QuotaProbe.from_env({"TICKET_FABLE_PROBE_SECONDS": "0"}))
        self.assertEqual(QuotaProbe.from_env({"TICKET_FABLE_PROBE_SECONDS": "soon"}).interval, 900)

    def test_a_plain_http_remote_url_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertIsNone(QuotaProbe.from_env({"TICKET_FABLE_PROBE_URL": "http://example.com/v1/messages"}))
        self.assertIn("probe disabled", err.getvalue())


if __name__ == "__main__":
    unittest.main()
