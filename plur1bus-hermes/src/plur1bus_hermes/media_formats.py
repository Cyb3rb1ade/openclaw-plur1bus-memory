"""Header and operating-limit checks before handing operator uploads to LiteRT."""

from __future__ import annotations

import struct
import zlib

from .validation import ValidationError

MAX_FILE_BYTES = 12 * 1024 * 1024
MAX_PIXELS = 100_000_000
MAX_SECONDS = 86_400


def _png(data: bytes) -> int:
    offset = 8
    pixels = 0
    image = False
    while offset + 12 <= len(data):
        length, kind = struct.unpack_from(">I4s", data, offset)
        end = offset + 8 + length
        if end + 4 > len(data) or zlib.crc32(data[offset + 4:end]) != struct.unpack_from(">I", data, end)[0]:
            break
        if kind == b"IHDR" and offset == 8 and length == 13:
            width, height = struct.unpack_from(">II", data, offset + 8)
            pixels = width * height
        elif not pixels or kind in {b"IHDR", b"acTL", b"fcTL", b"fdAT"}:
            break
        elif kind == b"IDAT" and length:
            image = True
        elif kind == b"IEND":
            if not length and image and end + 4 == len(data):
                return pixels
            break
        offset = end + 4
    raise ValidationError("Invalid or animated PNG")


def _jpeg(data: bytes) -> int:
    offset = 2
    pixels = 0
    while offset + 4 <= len(data) and data[offset] == 0xFF:
        marker = data[offset + 1]
        if marker == 0xFF:  # optional padding between segments
            offset += 1
            continue
        length = struct.unpack_from(">H", data, offset + 2)[0]
        end = offset + 2 + length
        if length < 2 or end > len(data):
            break
        if marker in (0xC0, 0xC1, 0xC2):
            if pixels or length < 11 or length != 8 + 3 * data[offset + 9]:
                break
            height, width = struct.unpack_from(">HH", data, offset + 5)
            pixels = width * height
        elif marker == 0xDA:  # start of scan
            if (pixels and length >= 8 and end < len(data) - 2 and data.endswith(b"\xff\xd9")
                    and b"\xff\xd8" not in data[end:]):
                return pixels
            break
        elif marker not in (0xC4, 0xDB, 0xDD, 0xFE) and not 0xE0 <= marker <= 0xEF:
            break
        offset = end
    raise ValidationError("Invalid or unsupported JPEG")


def _check_wav(data: bytes, max_seconds: int) -> None:
    """Accept one complete PCM data chunk and verify duration from the frame size."""
    if int.from_bytes(data[4:8], "little") + 8 != len(data):
        raise ValidationError("Invalid WAV size")
    offset, frame_size, sample_rate = 12, 0, 0
    audio = False
    while offset + 8 <= len(data):
        kind, size = struct.unpack_from("<4sI", data, offset)
        offset += 8
        end = offset + size
        if end > len(data):
            raise ValidationError("Truncated WAV")
        if kind == b"fmt ":
            if frame_size or size < 16:
                raise ValidationError("Invalid WAV format")
            codec, channels, sample_rate, byte_rate, frame_size, bits = struct.unpack_from("<HHIIHH", data, offset)
            if (codec != 1 or channels not in (1, 2) or not 8_000 <= sample_rate <= 192_000
                    or bits not in (8, 16, 24, 32) or frame_size != channels * (bits // 8)
                    or byte_rate != sample_rate * frame_size):
                raise ValidationError("Unsupported WAV format")
        elif kind == b"data":
            if audio or not frame_size or not size or size % frame_size:
                raise ValidationError("Invalid PCM data")
            if size > sample_rate * frame_size * max_seconds:
                raise ValidationError("Media exceeds audio duration limit")
            audio = True
        offset = end + (size % 2 if end < len(data) else 0)
    if offset != len(data) or not audio:
        raise ValidationError("Invalid PCM WAV")


def inspect_media(data: bytes, settings: dict) -> str:
    """Determine modality exclusively from bytes. Reject unsupported media before inference."""
    capture = settings["capture"]
    if not isinstance(data, bytes) or not 0 < len(data) <= (capture.get("maxFileBytes") or MAX_FILE_BYTES):
        raise ValidationError("Invalid media size")
    if data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        if not settings["modalities"]["audio"]:
            raise ValidationError("Audio uploads are disabled")
        _check_wav(data, capture.get("maxAudioSeconds") or MAX_SECONDS)
        return "audio"
    if not settings["modalities"]["image"]:
        raise ValidationError("Image uploads are disabled")
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        pixels = _png(data)
    elif data.startswith(b"\xff\xd8\xff"):
        pixels = _jpeg(data)
    else:
        raise ValidationError("Only JPEG, PNG or PCM WAV media are supported")
    if pixels > (capture.get("maxImagePixels") or MAX_PIXELS):
        raise ValidationError("Media exceeds image pixel limit")
    return "image"
