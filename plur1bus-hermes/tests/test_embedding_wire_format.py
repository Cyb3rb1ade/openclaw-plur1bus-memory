import base64
import io
import json
import struct
from unittest.mock import patch

import pytest

from plur1bus_hermes.runtime import EmbeddingBackend
from plur1bus_hermes.validation import ValidationError


@pytest.mark.parametrize(("endpoint", "requested", "actual"), [
    ("https://api.openai.com/v1", "base64", "base64"),
    ("https://api.openai.com:443/v1", "base64", "base64"),
    ("https://api.openai.com:444/v1", "base64", "float"),
    ("https://api.openai.com.example/v1", "base64", "float"),
    ("https://api.openai.com/v1", "float", "float"),
])
def test_embedding_base64_requires_native_openai_origin(tmp_path, endpoint, requested, actual):
    vector = [0.125, -0.5]
    raw = base64.b64encode(struct.pack("<2f", *vector)).decode() if actual == "base64" else vector
    backend = EmbeddingBackend({"provider": "openai-compatible", "model": "text-embedding-3-small",
                                "dimensions": 2, "baseUrl": endpoint, "encodingFormat": requested,
                                "apiKey": "fixture"}, tmp_path)
    with patch("plur1bus_hermes.runtime._open_retrieval", return_value=io.BytesIO(
            json.dumps({"data": [{"embedding": raw}]}).encode())) as open_url:
        assert backend.embed("example") == vector
    assert json.loads(open_url.call_args.args[0].data)["encoding_format"] == actual
    backend.close()


@pytest.mark.parametrize("raw", ["!!!!", "AQID", base64.b64encode(struct.pack("<f", float("nan"))).decode()])
def test_embedding_rejects_malformed_and_nonfinite_wire_vectors(tmp_path, raw):
    backend = EmbeddingBackend({"provider": "openai-compatible", "model": "text-embedding-3-small",
                                "dimensions": 1, "encodingFormat": "base64", "apiKey": "fixture"}, tmp_path)
    with patch("plur1bus_hermes.runtime._open_retrieval", return_value=io.BytesIO(
            json.dumps({"data": [{"embedding": raw}]}).encode())), pytest.raises(ValidationError):
        backend.embed("example")
    backend.close()
