"""One local LiteRT-LM embedding service shared by Hermes processes."""

from __future__ import annotations

import argparse
import base64
from collections.abc import Mapping
from contextlib import contextmanager
import hashlib
from importlib.metadata import PackageNotFoundError, version
import json
import logging
import os
from pathlib import Path
import socket
import socketserver
import stat
import sys
import time

from . import file_lock
from .embedding_ipc import (
    EngineIpcError,
    _assert_peer,
    _deadline,
    _private_dir,
    _private_socket,
    _read_frame,
    _vectors,
    _write_frame,
)
from .embeddinggemma2 import MATRYOSHKA_DIMENSIONS, MODEL_ID, PASSAGE_PREFIX, QUERY_PREFIX
from .validation import ValidationError

LOGGER = logging.getLogger(__name__)
PROVIDER = "litert-lm"
SDK_VERSION = "0.20.1"
MODEL_SHA256 = "e7a8a2204b91e0f96e92960e84a09a89212e1633dcb7575a9bf3378b4df77f4c"
# A change to the SDK, model bytes, backend or text formatting selects a new vector space.
REVISION = f"cpu-v1-litert-{SDK_VERSION}-{MODEL_SHA256}"
FIELDS = frozenset({"provider", "model", "dimensions", "revision", "socketPath"})
_MEDIA_LIMIT = 12 * 1024 * 1024
_REQUEST_LIMIT = 4 * ((_MEDIA_LIMIT + 2) // 3) + 4096
_RESPONSE_LIMIT = 32 * 1024
_TEXT_LIMIT = 128 * 1024
_TIMEOUT_SECONDS = 60


def _socket_path(value: str | Path) -> Path:
    if sys.platform not in {"darwin", "linux"}:
        raise ValidationError("LiteRT-LM shared service requires macOS or Linux")
    if not isinstance(value, (str, Path)) or "\0" in str(value):
        raise ValidationError("LiteRT-LM requires an absolute Unix socket path")
    path = Path(value)
    if not path.is_absolute() or ".." in path.parts or path.suffix != ".sock":
        raise ValidationError("LiteRT-LM requires an absolute Unix socket path ending in .sock")
    if len(os.fsencode(path)) >= (104 if sys.platform == "darwin" else 108):
        raise ValidationError("LiteRT-LM socket path is too long")
    return path


def target_config(socket_path: str | Path, dimensions: int = 768) -> dict:
    """Create the profile configuration for the pinned shared model."""
    config = {"provider": PROVIDER, "model": MODEL_ID, "dimensions": dimensions,
              "revision": REVISION, "socketPath": str(socket_path)}
    validate_config(config)
    return config


def validate_config(config: Mapping) -> None:
    """Reject other models, fallback, remote routing and vector-space drift offline."""
    if any(key not in FIELDS and key != "_scopeId" and not key.startswith("cache") for key in config):
        raise ValidationError("LiteRT-LM accepts only the pinned model and a local socket")
    if config.get("provider") != PROVIDER or config.get("model") != MODEL_ID or config.get("revision") != REVISION:
        raise ValidationError("LiteRT-LM requires the pinned EmbeddingGemma 2 revision")
    if type(config.get("dimensions")) is not int or config["dimensions"] not in MATRYOSHKA_DIMENSIONS:
        raise ValidationError("LiteRT-LM dimensions must be 128, 256, 512 or 768")
    _socket_path(config.get("socketPath"))


class ServiceOffline(RuntimeError):
    """Transport unavailable. Only explicit operator requests may start a local service."""


class LiteRTEmbedding:
    """Send only the requested content to the owner-only model socket."""

    def __init__(self, config: Mapping) -> None:
        validate_config(config)
        self.path = _socket_path(config["socketPath"])
        self.dimensions = config["dimensions"]

    def embed(self, text: str, *, purpose: str) -> list[float]:
        if not isinstance(text, str) or not text.strip() or len(text.encode("utf-8")) > _TEXT_LIMIT:
            raise ValidationError("LiteRT-LM requires nonempty text within the input limit")
        if purpose not in {"query", "passage"}:
            raise ValidationError("LiteRT-LM text purpose must be query or passage")
        return self._request("text", text, purpose)

    def embed_media(self, kind: str, data: bytes) -> list[float]:
        """Embed an explicitly supplied image or audio payload."""
        if kind not in ("image", "audio") or not isinstance(data, bytes) or not 0 < len(data) <= _MEDIA_LIMIT:
            raise ValidationError("LiteRT-LM requires image or audio bytes up to 12 MiB")
        return self._request(kind, base64.b64encode(data).decode("ascii"), "passage")

    def _request(self, kind: str, value: str, purpose: str) -> list[float]:
        deadline = time.monotonic() + _TIMEOUT_SECONDS
        request = {"revision": REVISION, "dimensions": self.dimensions,
                   "kind": kind, "value": value, "purpose": purpose}
        try:
            _private_dir(self.path.parent)
            _private_socket(self.path)
            with socket.socket(socket.AF_UNIX) as connection:
                connection.settimeout(_deadline(deadline))
                connection.connect(str(self.path))
                _assert_peer(connection)
                _write_frame(connection, request, _REQUEST_LIMIT, deadline)
                result = _read_frame(connection, _RESPONSE_LIMIT, deadline)
        except (OSError, EngineIpcError):
            raise ServiceOffline("shared LiteRT-LM embedding service is unavailable") from None
        if result.get("revision") != REVISION or result.get("dimensions") != self.dimensions or "vector" not in result:
            raise RuntimeError("shared LiteRT-LM service rejected the request or returned a different vector space")
        try:
            return _vectors([result["vector"]], 1, self.dimensions)[0]
        except EngineIpcError:
            raise RuntimeError("shared LiteRT-LM service returned an invalid embedding") from None


@contextmanager
def open_engine(model_file: Path, cache_dir: Path | None = None):
    """Load the checksum-verified official model once in the service process."""
    with model_file.open("rb") as handle:
        if hashlib.file_digest(handle, "sha256").hexdigest() != MODEL_SHA256:
            raise ValidationError("LiteRT-LM model checksum differs from the pinned EmbeddingGemma 2 export")
    try:
        if version("litert-lm-api") != SDK_VERSION:
            raise ValidationError(f"install litert-lm-api=={SDK_VERSION} in the service environment")
        from litert_lm import Backend, Content, EmbeddingEngine, EmbeddingOptions
    except (PackageNotFoundError, ImportError) as error:
        raise RuntimeError(f"install litert-lm-api=={SDK_VERSION} in the service environment") from error

    cpu = Backend.CPU()
    options = {"cache_dir": str(cache_dir)} if cache_dir is not None else {}
    with EmbeddingEngine(str(model_file), backend=cpu, vision_backend=cpu, audio_backend=cpu, **options) as engine:
        def embed(kind: str, value: str | bytes, purpose: str, dimensions: int) -> list[float]:
            if kind == "text":
                content = (QUERY_PREFIX if purpose == "query" else PASSAGE_PREFIX) + value
            elif kind == "image":
                content = Content.ImageBytes(value)
            else:
                content = Content.AudioBytes(value)
            options = EmbeddingOptions(normalize=True, output_size=dimensions)
            return list(engine.compute_embedding(content, options).embedding)

        yield embed


def _embed_request(embed, request: dict) -> dict:
    if request.keys() != {"revision", "dimensions", "kind", "value", "purpose"} or request["revision"] != REVISION:
        raise ValidationError("invalid LiteRT-LM request or model revision")
    width, kind, value, purpose = (request[key] for key in ("dimensions", "kind", "value", "purpose"))
    if type(width) is not int or width not in MATRYOSHKA_DIMENSIONS or not isinstance(value, str):
        raise ValidationError("invalid LiteRT-LM dimensions or input")
    if kind == "text":
        if purpose not in {"query", "passage"} or not value.strip() or len(value.encode("utf-8")) > _TEXT_LIMIT:
            raise ValidationError("invalid LiteRT-LM text")
    elif kind in ("image", "audio") and purpose == "passage":
        value = base64.b64decode(value, validate=True)
        if not 0 < len(value) <= _MEDIA_LIMIT:
            raise ValidationError("invalid LiteRT-LM media size")
    else:
        raise ValidationError("unsupported LiteRT-LM input")
    vector = _vectors([embed(kind, value, purpose, width)], 1, width)[0]
    return {"revision": REVISION, "dimensions": width, "vector": vector}


class _Handler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        deadline = time.monotonic() + _TIMEOUT_SECONDS
        try:
            _assert_peer(self.request)
            request = _read_frame(self.request, _REQUEST_LIMIT, deadline)
        except (OSError, EngineIpcError):
            LOGGER.debug("LiteRT-LM request ended before a trusted frame was received")
            return
        try:
            result = _embed_request(self.server.embed, request)
        except (RuntimeError, ValueError) as error:
            LOGGER.debug("LiteRT-LM request failed (%s)", type(error).__name__)
            result = {"error": "embedding_failed"}
        try:
            _write_frame(self.request, result, _RESPONSE_LIMIT, deadline)
        except (OSError, EngineIpcError):
            LOGGER.debug("LiteRT-LM client closed before receiving the result")


def _remove_stale_socket(path: Path) -> None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.geteuid():
        raise ValidationError("unsafe LiteRT-LM socket path")
    with socket.socket(socket.AF_UNIX) as probe:
        probe.settimeout(0.25)
        try:
            probe.connect(str(path))
        except ConnectionRefusedError:
            if not os.path.samestat(info, path.lstat()):
                raise ValidationError("LiteRT-LM socket changed during startup") from None
            path.unlink()
        else:
            raise RuntimeError("another listener is already running on the LiteRT-LM socket")


@contextmanager
def shared_server(socket_path: Path, open_model):
    """Hold ownership across loading and serving. A stale socket is recovered under the lock."""
    path = _socket_path(socket_path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    _private_dir(path.parent)
    descriptor = file_lock.open_lock(path.with_suffix(".lock"))
    try:
        try:
            file_lock.flock(descriptor, file_lock.LOCK_EX | file_lock.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("shared LiteRT-LM service is already running on this socket") from None
        _remove_stale_socket(path)
        with socketserver.UnixStreamServer(str(path), _Handler, bind_and_activate=False) as server:
            server.server_bind()
            try:
                path.chmod(0o600)
                with open_model() as server.embed:
                    # An owner check can connect only once inference is ready.
                    server.server_activate()
                    yield server
            finally:
                path.unlink()
    finally:
        os.close(descriptor)


def main(argv: list[str] | None = None) -> int:
    """Run the standalone local embedding service."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket-path", required=True, type=Path)
    parser.add_argument("--model-file", required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        def open_model():
            return open_engine(args.model_file.resolve(strict=True), args.socket_path.parent)

        with shared_server(args.socket_path, open_model) as server:
            print(json.dumps({"ready": True, "embedding": target_config(args.socket_path)}), flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        return 0
    except (OSError, EngineIpcError, RuntimeError, ValidationError) as error:
        parser.exit(1, f"LiteRT-LM: {error}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
