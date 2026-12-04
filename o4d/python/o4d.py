# SPDX-License-Identifier: MIT
"""Reference writer and reader for the `.o4d` dynamic Gaussian file (version 1).

A scene is a run of time windows. Inside a window every Gaussian keeps one
slot, and its position, rotation, opacity and colour are sampled at a fixed
rate. Scale and the part of the window the Gaussian exists in are constant.
The samples are stored as a cosine transform along time, quantized with one
step per attribute, and entropy coded. `../SPEC.md` is the specification.

Needs Python 3.9 or later and NumPy.
"""

from __future__ import annotations

import json
import lzma
import struct
import zlib
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np

MAGIC = b"\x89O4D\r\n\x1a\n"
VERSION = 1

LIFETIME, SCALE, BASE_ROTATION, POSITION, ROTATION, OPACITY, COLOR = range(1, 8)
CODEC_RAW, CODEC_ZLIB, CODEC_XZ = 0, 1, 2
PER_SLOT, COSINE = 0, 1
STREAM_HEADER = struct.Struct("<BBBBBBHdII")
BASE_ROTATION_STEP = 1.0 / 127.0
MINIMUM_OPACITY = 1.0 / 255.0


@dataclass(frozen=True)
class Steps:
    """Quantization steps. Position is in scene units, colour and opacity in 0...1."""

    position: float = 0.0002
    rotation: float = 0.024
    opacity: float = 0.03
    color: float = 0.02
    log_scale: float = 1.0 / 64.0


QUALITIES = {
    "high": Steps(position=0.0001, rotation=0.012, opacity=0.015, color=0.012),
    "balanced": Steps(),
    "small": Steps(position=0.0004, rotation=0.04, opacity=0.05, color=0.03),
}


def cosine_basis(states: int) -> np.ndarray:
    """Row k is the k-th orthonormal DCT-II basis function over `states` samples."""
    sample = np.arange(states)
    basis = np.cos(np.pi * (sample[None] + 0.5) * sample[:, None] / states) * np.sqrt(2.0 / states)
    basis[0] /= np.sqrt(2.0)
    return basis


def multiply(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Hamilton product of xyzw quaternions."""
    ax, ay, az, aw = np.moveaxis(a, -1, 0)
    bx, by, bz, bw = np.moveaxis(b, -1, 0)
    return np.stack([
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ], -1)


def _morton(points: np.ndarray) -> np.ndarray:
    low, high = points.min(0), points.max(0)
    cells = np.clip((points - low) / max(float((high - low).max()), 1e-12) * 1023, 0, 1023).astype(np.uint64)

    def spread(value: np.ndarray) -> np.ndarray:
        value = (value | (value << 16)) & 0x030000FF
        value = (value | (value << 8)) & 0x0300F00F
        value = (value | (value << 4)) & 0x030C30C3
        return (value | (value << 2)) & 0x09249249

    return spread(cells[:, 0]) | (spread(cells[:, 1]) << 1) | (spread(cells[:, 2]) << 2)


def _pack(values: np.ndarray, codec: int) -> tuple[int, bytes]:
    """Zigzag, then byte planes: every low byte, then every next byte."""
    values = values.astype(np.int64).ravel()
    zigzag = ((values << 1) ^ (values >> 63)).astype(np.uint64)
    top = int(zigzag.max()) if len(zigzag) else 0
    if top >= 1 << 32:
        raise ValueError("a quantized value does not fit four bytes; use a larger step")
    width = 1 if top < 1 << 8 else 2 if top < 1 << 16 else 3 if top < 1 << 24 else 4
    raw = b"".join(((zigzag >> (8 * plane)) & 255).astype(np.uint8).tobytes() for plane in range(width))
    if codec == CODEC_XZ:
        return width, lzma.compress(raw, format=lzma.FORMAT_XZ, preset=6)
    if codec == CODEC_ZLIB:
        return width, zlib.compress(raw, 9)
    return width, raw


def _unpack(payload: bytes, width: int, codec: int, symbols: int) -> np.ndarray:
    raw = lzma.decompress(payload, format=lzma.FORMAT_XZ) if codec == CODEC_XZ else zlib.decompress(payload) if codec == CODEC_ZLIB else payload
    if len(raw) != symbols * width:
        raise ValueError("stream length does not match its header")
    planes = np.frombuffer(raw, np.uint8).reshape(width, symbols).astype(np.uint64)
    zigzag = np.zeros(symbols, np.uint64)
    for plane in range(width):
        zigzag |= planes[plane] << np.uint64(8 * plane)
    return (zigzag >> np.uint64(1)).astype(np.int64) ^ -(zigzag & np.uint64(1)).astype(np.int64)


def encode_window(position, rotation, opacity, color, scale, first, last, steps: Steps = Steps(),
                  codec: int = CODEC_XZ) -> tuple[bytes, int]:
    """Encodes one window and returns its bytes and the slots kept.

    position (states, slots, 3), rotation (states, slots, 4) xyzw, opacity
    (states, slots), color (states, slots, 3) display sRGB in 0...1, scale
    (slots, 3) linear. A slot exists from state `first` to state `last`.
    Values outside that span are ignored. Slots never more opaque than 1/255
    are dropped.
    """
    position = np.asarray(position, np.float64)
    rotation = np.asarray(rotation, np.float64)
    opacity = np.clip(np.asarray(opacity, np.float64), 0, 1)
    color = np.clip(np.asarray(color, np.float64), 0, 1)
    scale = np.asarray(scale, np.float64)
    states = position.shape[0]
    if not 2 <= states <= 256:
        raise ValueError("a window holds 2 to 256 states")
    first = np.clip(np.asarray(first, np.int64), 0, states - 1)
    last = np.clip(np.asarray(last, np.int64), 0, states - 1)
    index = np.arange(states)[:, None]
    alive = (index >= first[None]) & (index <= last[None])
    keep = (last > first) & ((opacity * alive).max(0) > MINIMUM_OPACITY) & np.all(scale > 0, axis=1)
    if not keep.any():
        raise ValueError("no Gaussian in this window is ever visible")
    position, rotation, opacity, color = position[:, keep], rotation[:, keep], opacity[:, keep], color[:, keep]
    scale, first, last = scale[keep], first[keep], last[keep]
    # Outside its span a slot holds its nearest value, which keeps the transform quiet there.
    hold = np.clip(index, first[None], last[None])
    position = np.take_along_axis(position, hold[:, :, None], 0)
    rotation = np.take_along_axis(rotation, hold[:, :, None], 0)
    opacity = np.take_along_axis(opacity, hold, 0)
    color = np.take_along_axis(color, hold[:, :, None], 0)
    # Neighbours in space move alike, so they are made neighbours in the file.
    order = np.argsort(_morton(position.mean(0)), kind="stable")
    position, rotation, opacity, color = position[:, order], rotation[:, order], opacity[:, order], color[:, order]
    scale, first, last = scale[order], first[order], last[order]
    slots = position.shape[1]

    rotation = rotation / np.maximum(np.linalg.norm(rotation, axis=-1, keepdims=True), 1e-30)
    for state in range(1, states):
        flip = (rotation[state] * rotation[state - 1]).sum(-1) < 0
        rotation[state, flip] *= -1
    base_bins = np.round(rotation[0] / BASE_ROTATION_STEP)
    degenerate = ~base_bins.any(axis=1)
    base_bins[degenerate, 3] = 127
    base = base_bins * BASE_ROTATION_STEP
    base /= np.linalg.norm(base, axis=-1, keepdims=True)
    # Rotation since the base orientation. A rigid part turns all of its Gaussians by the same amount.
    relative = multiply(rotation, (base * np.array([-1.0, -1.0, -1.0, 1.0]))[None])
    relative[:, relative[0, :, 3] < 0] *= -1

    red, green, blue = color[..., 0], color[..., 1], color[..., 2]
    luma_chroma = np.stack([(red + 2 * green + blue) / 4, (red - blue) / 2, (2 * green - red - blue) / 4], -1)

    basis = cosine_basis(states)

    def transform(values: np.ndarray, step: float) -> np.ndarray:
        return np.round(np.einsum("ks,sn->kn", basis, values) / step).astype(np.int64)

    jobs: list[tuple[int, int, int, int, float, np.ndarray]] = []
    jobs.append((LIFETIME, 0, PER_SLOT, 0, 1.0, first))
    jobs.append((LIFETIME, 1, PER_SLOT, 0, 1.0, last))
    for axis in range(3):
        jobs.append((SCALE, axis, PER_SLOT, 0, steps.log_scale, np.round(np.log(scale[:, axis]) / steps.log_scale)))
    for axis in range(4):
        jobs.append((BASE_ROTATION, axis, PER_SLOT, 0, BASE_ROTATION_STEP, base_bins[:, axis]))
    for axis in range(3):
        bins = transform(position[..., axis], steps.position)
        jobs.append((POSITION, axis, COSINE, 1, steps.position, np.diff(bins, axis=1, prepend=0)))
    for axis in range(4):
        jobs.append((ROTATION, axis, COSINE, 0, steps.rotation, transform(relative[..., axis], steps.rotation)))
    jobs.append((OPACITY, 0, COSINE, 0, steps.opacity, transform(opacity, steps.opacity)))
    for axis in range(3):
        jobs.append((COLOR, axis, COSINE, 0, steps.color, transform(luma_chroma[..., axis], steps.color)))

    with ThreadPoolExecutor() as pool:
        packed = list(pool.map(lambda job: _pack(job[5], codec), jobs))
    blob = bytearray()
    for (attribute, channel, kind, prediction, step, values), (width, payload) in zip(jobs, packed):
        blob += STREAM_HEADER.pack(attribute, channel, width, codec, kind, prediction, 0, step, values.size, len(payload))
        blob += payload
    return bytes(blob), slots


def decode_window(blob: bytes, slots: int, states: int) -> dict[str, np.ndarray]:
    """The reference decoder. Returns position, rotation (xyzw), opacity, color, scale, first and last."""
    streams: dict[tuple[int, int], np.ndarray] = {}
    cursor = 0
    while cursor < len(blob):
        attribute, channel, width, codec, kind, prediction, _, step, symbols, length = STREAM_HEADER.unpack_from(blob, cursor)
        cursor += STREAM_HEADER.size
        values = _unpack(blob[cursor:cursor + length], width, codec, symbols)
        cursor += length
        if kind == COSINE:
            values = values.reshape(states, slots)
            if prediction == 1:
                values = np.cumsum(values, axis=1)
            values = np.einsum("ks,kn->sn", cosine_basis(states), values * step)
        else:
            values = values.reshape(slots) * step
        streams[(attribute, channel)] = values

    def channels(attribute: int, count: int) -> np.ndarray:
        return np.stack([streams[(attribute, channel)] for channel in range(count)], -1)

    base = channels(BASE_ROTATION, 4)
    base /= np.linalg.norm(base, axis=-1, keepdims=True)
    relative = channels(ROTATION, 4)
    relative /= np.maximum(np.linalg.norm(relative, axis=-1, keepdims=True), 1e-30)
    luma, orange, green = np.moveaxis(channels(COLOR, 3), -1, 0)
    return {
        "position": channels(POSITION, 3),
        "rotation": multiply(relative, base[None]),
        "opacity": np.clip(streams[(OPACITY, 0)], 0, 1),
        "color": np.clip(np.stack([luma + orange - green, luma + green, luma - orange - green], -1), 0, 1),
        "scale": np.exp(channels(SCALE, 3)),
        "first": np.rint(streams[(LIFETIME, 0)]).astype(np.int64),
        "last": np.rint(streams[(LIFETIME, 1)]).astype(np.int64),
    }


class Writer:
    """Writes windows as they are encoded, then the index that locates them."""

    def __init__(self, path: Path, generator: str = "omlin o4d", source: str | None = None,
                 up_axis: str | None = None):
        """`up_axis` is the file's up direction: "+y" for Y-up content, "-y" for the 3DGS convention."""
        self.path = Path(path)
        self.up_axis = up_axis
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.file = open(self.path, "wb")
        self.file.write(MAGIC + struct.pack("<IIQ", VERSION, 0, 0))
        self.windows: list[dict] = []
        self.audio: dict | None = None
        self.clock = 0.0
        self.generator = generator
        self.source = source

    def add_window(self, blob: bytes, slots: int, states: int, rate: float) -> None:
        self.windows.append({
            "start": self.clock, "rate": rate, "states": states, "slots": slots,
            "offset": self.file.tell(), "length": len(blob),
        })
        self.file.write(blob)
        self.clock += (states - 1) / rate

    def add_audio(self, data: bytes, codec: str, start: float = 0.0, gain: float = 1.0) -> None:
        self.audio = {"codec": codec, "offset": self.file.tell(), "length": len(data), "start": start, "gain": gain}
        self.file.write(data)

    def close(self) -> int:
        index = {
            "format": "omlin-gaussian-tracks", "version": VERSION, "duration": self.clock,
            "colorSpace": "srgb", "generator": self.generator, "windows": self.windows,
        }
        if self.source:
            index["source"] = self.source
        if self.up_axis:
            index["upAxis"] = self.up_axis
        if self.audio:
            index["audio"] = self.audio
        encoded = json.dumps(index, separators=(",", ":")).encode()
        offset = self.file.tell()
        self.file.write(encoded)
        self.file.seek(len(MAGIC))
        self.file.write(struct.pack("<IIQ", VERSION, len(encoded), offset))
        self.file.close()
        return self.path.stat().st_size


def read_index(path: Path) -> dict:
    with open(path, "rb") as file:
        head = file.read(24)
        if head[:8] != MAGIC:
            raise ValueError("not an .o4d file")
        version, length, offset = struct.unpack("<IIQ", head[8:])
        if version != VERSION:
            raise ValueError(f"unsupported .o4d version {version}")
        file.seek(offset)
        return json.loads(file.read(length))


def read_window(path: Path, index: dict, window: int) -> dict[str, np.ndarray]:
    entry = index["windows"][window]
    with open(path, "rb") as file:
        file.seek(entry["offset"])
        return decode_window(file.read(entry["length"]), entry["slots"], entry["states"])
