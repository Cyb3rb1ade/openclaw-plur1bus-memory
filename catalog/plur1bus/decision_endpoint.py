"""Bounded HTTP ports for System One and the explicit loopback chat wire."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import http.client
from ipaddress import ip_address, ip_network
import json
import re
import socket
import time
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from urllib.parse import urlsplit

TYPESAFE_URL = "https://api.typesafe.ai/v1/systemone"
MAX_REPLY = 1024 * 1024
_PRIVATE = tuple(map(ip_network, (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fd7a:115c:a1e0::/48",
)))
_BLOCKED = tuple(map(ip_network, (
    "0.0.0.0/8", "100.100.100.200", "168.63.129.16", "192.0.0.192", "fd00:ec2::/32",
)))
_BAD_NAMES = {"metadata", "metadata.google.internal", "instance-data"}


@dataclass(frozen=True)
class Endpoint:
    url: str
    host: str
    loopback: bool
    private: bool


def decision_host_hash(host: str) -> str:
    """Bind data transfer approval to a normalized host including its nondefault port."""
    return hashlib.sha256(host.strip().lower().encode()).hexdigest()


def _address_kind(value: str) -> tuple[bool, bool]:
    address = ip_address(value)
    address = getattr(address, "ipv4_mapped", None) or address
    if (address.is_unspecified or address.is_link_local or address.is_multicast
            or any(address in net for net in _BLOCKED)):
        raise ValueError("forbidden-address")
    return address.is_loopback, address.is_loopback or any(address in net for net in _PRIVATE)


def endpoint_for(base_url: str, *, local: bool = False, wire: str = "systemone") -> Endpoint:
    """Validate a configured target before credential lookup, without resolving a name."""
    if (not isinstance(base_url, str) or not base_url.isascii() or len(base_url) > 2048
            or re.search(r"[\s\\?#\x00-\x1f\x7f]", base_url)):
        raise ValueError("invalid-url")
    parsed = urlsplit(base_url)
    name = parsed.hostname
    if (parsed.scheme not in ("http", "https") or not name or "@" in parsed.netloc or "%" in name
            or name.rstrip(".") in _BAD_NAMES or parsed.port == 0):
        raise ValueError("invalid-url")
    try:
        literal = ip_address(name)
    except ValueError:
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,252}", name):
            raise ValueError("invalid-host") from None
        loopback = name == "localhost"
        private = loopback or name.endswith((".localhost", ".local", ".ts.net"))
        host = name
    else:
        loopback, private = _address_kind(name)
        host = f"[{literal}]" if literal.version == 6 else str(literal)
    if local and not loopback:
        raise ValueError("local-only")
    if parsed.scheme == "http" and not private:
        raise ValueError("http-public")
    if parsed.port and parsed.port != (443 if parsed.scheme == "https" else 80):
        host += f":{parsed.port}"
    path = parsed.path.rstrip("/")
    if wire not in ("chat", "systemone"):
        raise ValueError("invalid-wire")
    method = "/chat/completions" if wire == "chat" else "/systemone"
    if not path.endswith("/v1" + method):
        path += ("" if path.endswith("/v1") else "/v1") + method
    return Endpoint(f"{parsed.scheme}://{host}{path}", host, loopback, private)


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("redirect-refused")


def fixed_opener(request: Request, *, timeout: float):
    """Use only the fixed TypeSafe target, without HTTP redirects or environment proxies."""
    if request.full_url != TYPESAFE_URL:
        raise ValueError("invalid-typesafe-endpoint")
    return build_opener(ProxyHandler({}), _NoRedirect()).open(request, timeout=timeout)


def _read_reply(response):
    blob = response.read(MAX_REPLY + 1)
    if len(blob) > MAX_REPLY:
        raise ValueError("response-too-large")
    return json.loads(blob)


def post(*, endpoint: Endpoint, body: dict, credential: str, timeout: float,
         deadline: float, fixed=False, opener=fixed_opener):
    """POST once. Pin the checked custom address while preserving TLS host verification."""
    headers = {"Content-Type": "application/json"}
    if credential:
        headers["Authorization"] = "Bearer " + credential
    payload = json.dumps(body, ensure_ascii=False, allow_nan=False).encode()
    if time.monotonic() >= deadline:
        raise TimeoutError
    if fixed:
        request = Request(endpoint.url, data=payload, headers=headers)
        with opener(request, timeout=timeout) as response:
            return _read_reply(response)

    parsed = urlsplit(endpoint.url)
    cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    connection = cls(parsed.hostname, parsed.port, timeout=timeout)
    records = socket.getaddrinfo(connection.host, connection.port, type=socket.SOCK_STREAM)
    if not records:
        raise OSError("dns-unresolved")
    for _, _, _, _, address in records:
        loopback, private = _address_kind(address[0])
        if (endpoint.loopback and not loopback) or (endpoint.private and not private):
            raise ValueError("resolved-address")

    def connect_checked(_address, _timeout, _source_address):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        # create_connection receives the validated numeric address. There is no
        # second resolution of a mutable host name between the check and connect.
        return socket.create_connection((records[0][4][0], connection.port), timeout=remaining)

    connection._create_connection = connect_checked
    try:
        connection.connect()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        connection.sock.settimeout(remaining)
        connection.request("POST", parsed.path, body=payload, headers=headers)
        with connection.getresponse() as response:
            if not 200 <= response.status < 300:
                raise OSError("http-error")
            return _read_reply(response)
    finally:
        connection.close()
