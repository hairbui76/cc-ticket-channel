"""Configuration shared by the Claude and Codex watchers."""

import os
import re
from pathlib import Path
from urllib.parse import urlsplit

from oauth import load_config

ACTOR_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


def add_broker_options(parser):
    parser.add_argument("--actor", default=os.getenv("TICKET_ACTOR"))
    parser.add_argument("--broker", default=os.getenv("TICKET_BROKER", "http://127.0.0.1:8765"))
    parser.add_argument("--token-file", type=Path, default=os.getenv("TICKET_TOKEN_FILE"))
    parser.add_argument("--oauth-config", type=Path, default=os.getenv("TICKET_OAUTH_CONFIG"))
    parser.add_argument("--socket", type=Path, default=os.getenv("TICKET_SOCKET"))


def broker_options(parser, args):
    if not args.actor or not ACTOR_ID.fullmatch(args.actor):
        parser.error("Set TICKET_ACTOR or --actor to a configured ID such as A or worker-01")
    url = urlsplit(args.broker)
    if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password or url.query or url.fragment:
        parser.error("Pass a broker HTTP(S) base URL without credentials, query or fragment")
    if url.scheme == "http" and url.hostname not in ("localhost", "127.0.0.1", "::1"):
        parser.error("Use HTTPS for a remote broker or forward a loopback port over SSH")
    if args.oauth_config and args.token_file:
        parser.error("Choose either --oauth-config or --token-file")
    key_path = args.token_file or Path.home() / ".ticket-channel" / f"{args.actor}.token"
    try:
        oauth = load_config(args.oauth_config, ("token_url", "client_id", "client_secret", "scope"),
                            "token_url") if args.oauth_config else None
        key = None if oauth else key_path.read_text(encoding="ascii").strip()
    except (OSError, ValueError) as error:
        parser.error(str(error))
    base = "http://localhost" if args.socket else args.broker.rstrip("/")
    return base, key, oauth
