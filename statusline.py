#!/usr/bin/env python3
"""Claude Code status line command that also records plan usage for the ticket watcher.

Claude Code pipes its status line JSON to stdin. This script prints one short line, such as
"5h 42% · 7d 18%" or "$3.42 session", and writes the usage it found to ~/.ticket-channel/usage.json
(or $TICKET_USAGE_FILE) in the /v1/usage body shape. channel.py reports that file to the broker.
Standard library only, no network, and it never fails: bad input still prints a line.
"""
import json
import math
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

WINDOWS = (("five_hour", "5 hours", "5h", 300), ("seven_day", "7 days", "7d", 10080))
SPEND_PERIODS = ("session", "month", "day")


def number(value):
    """A finite number, or None. Booleans are not numbers here."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(value) else None


def iso(value):
    """resets_at in any common form (Unix seconds or milliseconds, numeric text, ISO text) as UTC ISO."""
    if isinstance(value, str):
        text = value.strip()
        try:
            value = float(text)
        except ValueError:
            try:
                parsed = datetime.fromisoformat(text.replace("Z", "+00:00").replace("z", "+00:00"))
            except ValueError:
                return None
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    seconds = number(value)
    if seconds is None or seconds <= 0:
        return None
    if seconds > 1e11:  # milliseconds
        seconds /= 1000
    try:
        return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return None


def count(value):
    value = number(value)
    return int(value) if value is not None and value >= 0 else None


def usage(data):
    """The /v1/usage body for this status line input, or None when it holds no usage at all."""
    limits = data.get("rate_limits") if isinstance(data.get("rate_limits"), dict) else {}
    windows = []
    for key, label, _, minutes in WINDOWS:
        window = limits.get(key)
        used = number(window.get("used_percentage")) if isinstance(window, dict) else None
        if used is None:
            continue
        windows.append({"id": key, "label": label, "used_percent": round(min(max(used, 0), 100), 2),
                        "resets_at": iso(window.get("resets_at")), "window_minutes": minutes})

    spend = None
    limit = limits.get("spend_limit")
    if isinstance(limit, dict):
        used = number(limit.get("used_usd"))
        cap = number(limit.get("limit_usd"))
        used = used if used is not None and used >= 0 else None
        cap = cap if cap is not None and cap > 0 else None
        if used is not None or cap is not None:
            period = limit.get("period")
            spend = {"used_usd": used, "limit_usd": cap, "period": period if period in SPEND_PERIODS else None}
    if spend is None:
        cost = data.get("cost") if isinstance(data.get("cost"), dict) else {}
        used = number(cost.get("total_cost_usd"))
        if used is not None and used >= 0:
            spend = {"used_usd": used, "limit_usd": None, "period": "session"}

    tokens = None
    context = data.get("context_window") if isinstance(data.get("context_window"), dict) else {}
    tokens_in, tokens_out = count(context.get("total_input_tokens")), count(context.get("total_output_tokens"))
    if tokens_in is not None or tokens_out is not None:
        total = (tokens_in or 0) + (tokens_out or 0)
        tokens = {"input": tokens_in, "output": tokens_out, "total": total, "period": "session"}

    plan = next((value.strip()[:40] for value in (data.get("plan"), limits.get("plan"))
                 if isinstance(value, str) and value.strip()), None)
    if not windows and spend is None and tokens is None and plan is None:
        return None
    return {"source": "claude-statusline", "plan": plan,
            "observed_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "windows": windows, "spend": spend, "tokens": tokens}


def line(body, data):
    """One short status line."""
    if body is None:
        model = data.get("model") if isinstance(data, dict) else None
        name = model.get("display_name") if isinstance(model, dict) else None
        return name.strip()[:40] if isinstance(name, str) and name.strip() else "usage n/a"
    short = {key: tag for key, _, tag, _ in WINDOWS}
    parts = [f"{short[window['id']]} {window['used_percent']:.0f}%" for window in body["windows"]]
    spend = body["spend"]
    if spend and spend["used_usd"] is not None:
        if spend["limit_usd"] is not None:
            parts.append(f"${spend['used_usd']:.2f}/${spend['limit_usd']:.2f}")
        elif not parts:
            parts.append(f"${spend['used_usd']:.2f} {spend['period'] or ''}".strip())
    return " · ".join(parts) or "usage n/a"


def write(path, body):
    """Replaces the file atomically; the temporary file is created 0600 in the same folder."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".usage-", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as output:
            json.dump(body, output, separators=(",", ":"))
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def main():
    data = {}
    body = None
    try:
        data = json.loads(sys.stdin.read() or "null")
        if not isinstance(data, dict):
            data = {}
        body = usage(data)
        if body is not None:
            write(Path(os.getenv("TICKET_USAGE_FILE") or Path.home() / ".ticket-channel" / "usage.json").expanduser(), body)
    except Exception as exc:  # A status line must always print something.
        print(f"[statusline] {type(exc).__name__}", file=sys.stderr)
    try:
        text = line(body, data)
    except Exception:
        text = "usage n/a"
    print(text)


if __name__ == "__main__":
    main()
