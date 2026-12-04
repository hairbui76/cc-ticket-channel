"""Optional probe for per-model weekly limits of a Claude subscription, such as the Fable quota.

Claude Code's status line input only has the 5-hour and 7-day windows. The API reports the other
limits only in the rate-limit headers of a request to such a model, so the watcher sends a tiny
request (about 34 input tokens and 1 output token) at most every 15 minutes and reads them.

The setup token comes from a file (Claude Code does not pass CLAUDE_CODE_OAUTH_TOKEN to the
watcher). It is read before every probe, sent only in that request's Authorization header, and
never logged: log lines name a status code or an exception type, nothing else.
"""
import asyncio
import math
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

import aiohttp

DEFAULT_URL = "https://api.anthropic.com/v1/messages"
DEFAULT_MODEL = "claude-fable-5-2"
DEFAULT_INTERVAL = 900
MAX_DELAY = 6 * 3600
# A probe result is merged into usage reports until it is this old.
FRESH_FOR = 6 * 3600
TIMEOUT = 20
SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude."
UTILIZATION = re.compile(r"anthropic-ratelimit-unified-([a-z0-9_]+)-utilization")
# The status line already reports these two claims as five_hour and seven_day.
STATUS_LINE_CLAIMS = {"5h", "7d"}
TOKEN = re.compile(r"[!-~]{1,4096}")
LOOPBACK = {"127.0.0.1", "localhost", "::1"}


def log(message):
    print(f"[ticket-channel] Fable probe: {message}", file=sys.stderr, flush=True)


def iso(seconds):
    try:
        value = float(seconds)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(value) or value <= 0:
        return None
    try:
        return datetime.fromtimestamp(value, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return None


def claim_minutes(claim):
    """The window length a claim such as 7d_oi or 5h starts with, in minutes, or None."""
    match = re.match(r"(\d+)(m|h|d)(?:_|$)", claim)
    if not match:
        return None
    return int(match.group(1)) * {"m": 1, "h": 60, "d": 1440}[match.group(2)]


def window_for(claim, utilization, reset):
    percent = round(min(max(utilization * 100, 0.0), 100.0), 2)
    if claim == "7d_oi":
        return {"id": "seven_day_fable", "label": "7 days · Fable", "used_percent": percent,
                "resets_at": iso(reset), "window_minutes": 10080}
    return {"id": f"unified_{claim}"[:32], "label": claim[:40], "used_percent": percent,
            "resets_at": iso(reset), "window_minutes": claim_minutes(claim)}


def windows_from_headers(headers):
    """Usage windows for every anthropic-ratelimit-unified-<claim>-utilization header whose claim
    the status line does not already report. The Fable claim (7d_oi) comes first."""
    lowered = {name.lower(): value for name, value in headers.items()}
    windows = []
    for name, value in lowered.items():
        match = UTILIZATION.fullmatch(name)
        if not match or match.group(1) in STATUS_LINE_CLAIMS:
            continue
        try:
            utilization = float(value)
        except ValueError:
            continue
        if not math.isfinite(utilization):
            continue
        claim = match.group(1)
        windows.append(window_for(claim, utilization, lowered.get(f"anthropic-ratelimit-unified-{claim}-reset")))
    return sorted(windows, key=lambda window: (window["id"] != "seven_day_fable", window["id"]))


def duration(seconds):
    if seconds >= 3600:
        return f"{seconds / 3600:g} h"
    if seconds >= 60:
        return f"{seconds / 60:g} min"
    return f"{seconds:g} s"


class QuotaProbe:
    def __init__(self, token_path, interval=DEFAULT_INTERVAL, model=DEFAULT_MODEL, url=DEFAULT_URL,
                 clock=time.monotonic, timeout=TIMEOUT):
        self.token_path = token_path
        self.interval = interval
        self.model = model
        self.url = url
        self.clock = clock
        self.timeout = timeout
        self.delay = interval
        self.result = []
        self.result_at = None
        # Wall-clock time of the latest result, for a report that holds only the probe's windows.
        self.observed_at = None
        self.requests = 0
        self.warned = set()

    @classmethod
    def from_env(cls, env=os.environ):
        """The probe the environment asks for, or None when it is turned off."""
        try:
            interval = float(env.get("TICKET_FABLE_PROBE_SECONDS") or DEFAULT_INTERVAL)
        except ValueError:
            interval = DEFAULT_INTERVAL
        if not math.isfinite(interval) or interval <= 0:
            return None
        url = env.get("TICKET_FABLE_PROBE_URL") or DEFAULT_URL
        parts = urlsplit(url)
        if not (parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in LOOPBACK)) or not parts.hostname:
            log("TICKET_FABLE_PROBE_URL must be HTTPS (or HTTP on loopback); probe disabled")
            return None
        token_path = Path(env.get("TICKET_CLAUDE_OAUTH_TOKEN_FILE")
                          or Path.home() / ".ticket-channel" / "claude-oauth.token").expanduser()
        return cls(token_path, interval, env.get("TICKET_FABLE_PROBE_MODEL") or DEFAULT_MODEL, url)

    def windows(self):
        """The latest probe's windows, or [] once they are older than 6 hours."""
        if self.result_at is None or self.clock() - self.result_at > FRESH_FOR:
            return []
        return [dict(window) for window in self.result]

    def warn_once(self, kind, message):
        if kind not in self.warned:
            self.warned.add(kind)
            log(message)

    def token(self):
        """The setup token, or None (quietly) when the file is missing or empty."""
        try:
            text = self.token_path.read_text(encoding="utf-8", errors="replace").strip()
        except FileNotFoundError:
            return None
        except OSError as exc:
            self.warn_once("read", f"cannot read the token file ({type(exc).__name__})")
            return None
        if not text:
            return None
        if not TOKEN.fullmatch(text):
            self.warn_once("format", "the token file does not hold a single-line token; no probe")
            return None
        return text

    async def probe_once(self, http):
        """One probe when a token is available. Returns the seconds until the next one."""
        token = self.token()
        if token is None:
            return self.interval
        self.requests += 1
        headers = {"Authorization": f"Bearer {token}", "anthropic-beta": "oauth-2025-04-20",
                   "anthropic-version": "2023-06-01", "content-type": "application/json"}
        body = {"model": self.model, "max_tokens": 1, "system": SYSTEM, "messages": [{"role": "user", "content": "hi"}]}
        try:
            async with http.post(self.url, json=body, headers=headers, allow_redirects=False,
                                 timeout=aiohttp.ClientTimeout(total=self.timeout)) as response:
                windows = windows_from_headers(response.headers)
                status = response.status
                await response.read()
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError) as exc:
            return self.fail(type(exc).__name__)
        # A 429 can carry the headers too (a limit that is used up), so keep what came back.
        if windows or status == 200:
            self.result, self.result_at = windows, self.clock()
            self.observed_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if status != 200:
            return self.fail(f"HTTP {status}")
        self.delay = self.interval
        return self.interval

    def fail(self, what):
        self.delay = min(self.delay * 2, MAX_DELAY)
        log(f"{what}; next probe in {duration(self.delay)}")
        return self.delay

    async def run(self, stopped=lambda: False):
        """Probes until stopped() is true or the task is cancelled."""
        async with aiohttp.ClientSession() as http:
            while not stopped():
                delay = await self.probe_once(http)
                await asyncio.sleep(delay)
