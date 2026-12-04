#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Write the tiny `.o4d` test fixtures and what the reference decoder reads back from them.

    python make_fixtures.py ../fixtures
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import o4d  # noqa: E402

RATE = 8.0


def window(rng: np.random.Generator, slots: int, states: int):
    time = np.arange(states)[:, None, None] / RATE
    position = rng.uniform(-0.4, 0.4, size=(1, slots, 3)) + 0.05 * np.sin(rng.uniform(0, 6, size=(1, slots, 3)) + 3 * time)
    rotation = rng.normal(size=(1, slots, 4)) + time * rng.normal(scale=0.6, size=(1, slots, 4))
    rotation /= np.linalg.norm(rotation, axis=-1, keepdims=True)
    opacity = np.clip(rng.uniform(0.1, 0.95, size=(1, slots)) + time[..., 0] * rng.uniform(-0.3, 0.3, size=(1, slots)), 0, 1)
    color = np.clip(rng.uniform(0.05, 0.95, size=(1, slots, 3)) + time * rng.uniform(-0.2, 0.2, size=(1, slots, 3)), 0, 1)
    scale = np.exp(rng.uniform(-4.5, -2.5, size=(slots, 3)))
    first = np.zeros(slots, np.int64)
    last = np.full(slots, states - 1, np.int64)
    # Some slots are born late, some end early, and every seventh is too faint to keep.
    first[1::4] = rng.integers(1, states - 2, size=len(first[1::4]))
    last[2::4] = rng.integers(2, states - 1, size=len(last[2::4]))
    opacity[:, ::7] = 0.002
    return position, rotation, opacity, color, scale, first, last


def write(path: Path, seed: int, layout: list[tuple[int, int]], codec: int, audio: bool) -> dict:
    rng = np.random.default_rng(seed)
    writer = o4d.Writer(path, generator="omlin make_o4d_fixtures")
    for slots, states in layout:
        position, rotation, opacity, color, scale, first, last = window(rng, slots, states)
        blob, kept = o4d.encode_window(position, rotation, opacity, color, scale, first, last, codec=codec)
        decoded = o4d.decode_window(blob, kept, states)
        # The source survives within what the steps allow.
        alive = (np.arange(states)[:, None] >= decoded["first"][None]) & (np.arange(states)[:, None] <= decoded["last"][None])
        assert kept == slots - len(range(0, slots, 7))
        assert float(np.abs(decoded["opacity"] - 0.5).max()) <= 0.5
        nearest = np.abs(decoded["position"][:, :, None, :] - position[:, None, :, :]).max(-1)
        assert float(nearest.min(2)[alive].max()) < 0.002
        writer.add_window(blob, kept, states, RATE)
    if audio:
        writer.add_audio(bytes(range(32)), "mp3", start=0.25, gain=0.5)
    writer.close()
    index = o4d.read_index(path)
    windows = []
    for number, entry in enumerate(index["windows"]):
        decoded = o4d.read_window(path, index, number)
        rows = np.concatenate([
            decoded["position"], decoded["rotation"], decoded["opacity"][..., None], decoded["color"]], -1)
        windows.append({
            "start": entry["start"], "slots": entry["slots"], "states": entry["states"],
            "first": decoded["first"].tolist(), "last": decoded["last"].tolist(),
            "scale": np.round(decoded["scale"], 9).tolist(),
            # Per state, per slot: position, rotation xyzw, opacity, colour.
            "tracks": np.round(rows, 7).tolist(),
        })
    return {"duration": index["duration"], "windows": windows}


def main() -> None:
    directory = Path(sys.argv[1])
    directory.mkdir(parents=True, exist_ok=True)
    expected = {
        "motion": write(directory / "motion.o4d", 7, [(60, 9), (50, 9), (40, 5)], o4d.CODEC_XZ, audio=True),
        "plain": write(directory / "plain.o4d", 11, [(30, 4)], o4d.CODEC_ZLIB, audio=False),
    }
    (directory / "expected.json").write_text(json.dumps(expected, separators=(",", ":")))
    for name in ("motion", "plain"):
        print(name, (directory / f"{name}.o4d").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
