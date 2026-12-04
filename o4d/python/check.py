#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Decode the fixtures and compare them with `expected.json`.

    python check.py [../fixtures]

A reader in another language can be checked the same way: decode
`motion.o4d` and `plain.o4d` and compare with the numbers in `expected.json`.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import o4d  # noqa: E402


def main() -> None:
    directory = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "fixtures"
    expected = json.loads((directory / "expected.json").read_text())
    for name, scene in expected.items():
        path = directory / f"{name}.o4d"
        index = o4d.read_index(path)
        assert abs(index["duration"] - scene["duration"]) < 1e-9, f"{name}: duration"
        assert len(index["windows"]) == len(scene["windows"]), f"{name}: window count"
        for number, (entry, want) in enumerate(zip(index["windows"], scene["windows"])):
            where = f"{name} window {number}"
            assert (entry["start"], entry["slots"], entry["states"]) == (want["start"], want["slots"], want["states"]), where
            decoded = o4d.read_window(path, index, number)
            assert decoded["first"].tolist() == want["first"], f"{where}: first"
            assert decoded["last"].tolist() == want["last"], f"{where}: last"
            assert np.allclose(decoded["scale"], want["scale"], atol=1e-8), f"{where}: scale"
            rows = np.concatenate([
                decoded["position"], decoded["rotation"], decoded["opacity"][..., None], decoded["color"]], -1)
            assert np.allclose(rows, want["tracks"], atol=1e-6), f"{where}: tracks"
        print(f"{name}.o4d  {len(index['windows'])} windows  ok")


if __name__ == "__main__":
    main()
