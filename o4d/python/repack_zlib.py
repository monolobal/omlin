#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Rewrite an .o4d so every stream uses zlib.

Browsers can inflate zlib with DecompressionStream. They cannot inflate the
xz streams `o4d.py` writes by default. The quantized samples, window
timing and index fields stay the same; only the codec byte and payload bytes
change. The result is still a version-1 .o4d.
"""

from __future__ import annotations

import json
import lzma
import struct
import sys
import zlib
from pathlib import Path

MAGIC = b"\x89O4D\r\n\x1a\n"
STREAM = struct.Struct("<BBBBBBHdII")
CODEC_RAW, CODEC_ZLIB, CODEC_XZ = 0, 1, 2


def recode_window(blob: bytes) -> bytes:
    out = bytearray()
    cursor = 0
    while cursor < len(blob):
        attribute, channel, width, codec, kind, prediction, reserved, step, symbols, length = STREAM.unpack_from(blob, cursor)
        cursor += STREAM.size
        payload = blob[cursor:cursor + length]
        cursor += length
        if codec == CODEC_XZ:
            payload = zlib.compress(lzma.decompress(payload, format=lzma.FORMAT_XZ), 9)
            codec = CODEC_ZLIB
        elif codec not in (CODEC_RAW, CODEC_ZLIB):
            raise SystemExit(f"unknown codec {codec}")
        out += STREAM.pack(attribute, channel, width, codec, kind, prediction, reserved, step, symbols, len(payload))
        out += payload
    if cursor != len(blob):
        raise SystemExit("window streams do not fill their declared length")
    return bytes(out)


def repack(source: Path, dest: Path) -> None:
    data = source.read_bytes()
    if data[:8] != MAGIC:
        raise SystemExit(f"{source} is not an .o4d file")
    version, length, offset = struct.unpack_from("<IIQ", data, 8)
    if version != 1:
        raise SystemExit(f"unsupported version {version}")
    index = json.loads(data[offset:offset + length])
    dest.parent.mkdir(parents=True, exist_ok=True)
    with dest.open("wb") as out:
        out.write(MAGIC + struct.pack("<IIQ", 1, 0, 0))
        for number, window in enumerate(index["windows"], 1):
            blob = recode_window(data[window["offset"]:window["offset"] + window["length"]])
            window["offset"] = out.tell()
            window["length"] = len(blob)
            out.write(blob)
            print(f"window {number}/{len(index['windows'])}  {len(blob) / 1048576:.2f} MiB", flush=True)
        if "audio" in index:
            audio = index["audio"]
            raw = data[audio["offset"]:audio["offset"] + audio["length"]]
            audio["offset"] = out.tell()
            audio["length"] = len(raw)
            out.write(raw)
        encoded = json.dumps(index, separators=(",", ":")).encode()
        index_at = out.tell()
        out.write(encoded)
        out.seek(8)
        out.write(struct.pack("<IIQ", 1, len(encoded), index_at))
    print(f"wrote {dest} ({dest.stat().st_size / 1048576:.1f} MiB)")


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: repack_zlib.py source.o4d dest.o4d")
    repack(Path(sys.argv[1]), Path(sys.argv[2]))


if __name__ == "__main__":
    main()
