"""OAuth 2.0 client credentials and RFC 7662 introspection for broker access."""
import asyncio
import json
import time
from collections import OrderedDict
from pathlib import Path
from urllib.parse import quote_plus, urlsplit

import aiohttp

ACTORS = ("A", "B", "C")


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


class Introspector:
    def __init__(self, config):
        self.config = config
        self.clients = {client: actor for actor, client in config["actors"].items()}
        self.http = None
        self.verified = OrderedDict()
        self.cache_seconds = config.get("cache_seconds", 5)

    @classmethod
    def from_file(cls, path):
        config = load_config(path, ("introspection_url", "client_id", "client_secret",
                                   "issuer", "audience", "scope"), "introspection_url")
        ttl = config.get("cache_seconds", 5)
        if type(ttl) is not int or not 0 <= ttl <= 30:
            raise ValueError("OAuth cache_seconds must be an integer from 0 to 30")
        actors = config.get("actors")
        if (not isinstance(actors, dict) or set(actors) != set(ACTORS)
                or any(not isinstance(client, str) or not client.strip() for client in actors.values())
                or len(set(actors.values())) != len(ACTORS)):
            raise ValueError("Map A, B and C to three distinct OAuth client IDs")
        return cls(config)

    async def verify(self, token):
        cached = self.verified.get(token)
        if cached:
            verified_until, identity = cached
            if verified_until > time.monotonic() and identity[1] > time.time():
                self.verified.move_to_end(token)
                return identity
            del self.verified[token]
        async with self.http.post(self.config["introspection_url"],
                                  data={"token": token, "token_type_hint": "access_token"},
                                  headers=basic_auth(self.config), allow_redirects=False) as response:
            if response.status != 200:
                raise ValueError("OAuth introspection failed")
            data = await response.json()
        if not isinstance(data, dict) or data.get("active") is not True:
            return None
        client, expiry = data.get("client_id"), data.get("exp")
        audience, scope = data.get("aud"), data.get("scope")
        audiences = [audience] if isinstance(audience, str) else audience
        if (not isinstance(client, str) or client not in self.clients
                or type(expiry) is not int or expiry <= time.time()
                or data.get("iss") != self.config["issuer"]
                or not isinstance(audiences, list) or self.config["audience"] not in audiences
                or not isinstance(scope, str) or self.config["scope"] not in scope.split()):
            return None
        identity = self.clients[client], expiry
        if self.cache_seconds:
            self.verified[token] = time.monotonic() + self.cache_seconds, identity
            self.verified.move_to_end(token)
            if len(self.verified) > 128:
                self.verified.popitem(last=False)
        return identity
