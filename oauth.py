"""OAuth 2.0 client credentials and RFC 7662 introspection for broker access."""
import asyncio
import json
import time
from pathlib import Path
from urllib.parse import quote_plus, urlsplit

import aiohttp

def load_config(path, fields, endpoint):
    config = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(config, dict) or any(
        not isinstance(config.get(field), str) or not config[field].strip()
        for field in fields
    ):
        raise ValueError("Missing OAuth configuration fields: " + ", ".join(fields))
    url = urlsplit(config[endpoint])
    if url.scheme != "https" or not url.hostname or url.username or url.password or url.fragment:
        raise ValueError(f"{endpoint} must be an HTTPS URL without embedded credentials or fragment")
    return config


def basic_auth(config):
    return {"Authorization": aiohttp.encode_basic_auth(
        quote_plus(config["client_id"]), quote_plus(config["client_secret"]))}


class TokenSource:
    def __init__(self, http, config):
        self.http, self.config = http, config
        self.token = ""
        self.refresh_at = 0
        self.lock = asyncio.Lock()

    async def get(self):
        async with self.lock:
            if time.monotonic() < self.refresh_at:
                return self.token
            data = {"grant_type": "client_credentials", "scope": self.config["scope"]}
            if "audience" in self.config:
                data["audience"] = self.config["audience"]
            async with self.http.post(self.config["token_url"], data=data,
                                      headers=basic_auth(self.config), allow_redirects=False) as response:
                if response.status != 200:
                    raise ValueError(f"OAuth token endpoint returned HTTP {response.status}")
                result = await response.json()
            if not isinstance(result, dict):
                raise ValueError("Expected a JSON token object")
            token, lifetime = result.get("access_token"), result.get("expires_in")
            if (not isinstance(token, str) or not token.isascii() or not token
                    or any(ch.isspace() or ord(ch) < 32 for ch in token)
                    or str(result.get("token_type", "")).lower() != "bearer"
                    or type(lifetime) is not int or lifetime <= 0):
                raise ValueError("Expected a Bearer access token and a positive expires_in")
            self.token = token
            self.refresh_at = time.monotonic() + lifetime - min(30, lifetime / 2)
            return token

    def invalidate(self, token):
        if token == self.token:
            self.refresh_at = 0
