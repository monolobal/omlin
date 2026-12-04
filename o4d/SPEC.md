# O4D: a file format for dynamic Gaussians (version 1)

[中文](SPEC.zh-CN.md)

O4D is the file format Omlin uses for Gaussian scenes that move. Files end in `.o4d`. This document describes version 1. The reference implementation is [`python/o4d.py`](python/o4d.py), which both writes and reads.

## Model

A scene is a run of **time windows** placed end to end. Inside a window every Gaussian keeps one **slot**. Slots in different windows are unrelated.

A window is sampled at a fixed rate into `states` **states** (2 to 256). State `s` is at time `start + s / rate`, and the window covers `start <= t < start + (states - 1) / rate`, so the last state of a window is at the same time as the first state of the next.

Each slot has:

| Attribute | Changes over time | Meaning |
|---|---|---|
| Position | yes | scene units |
| Rotation | yes | unit quaternion, xyzw |
| Opacity | yes | 0 to 1 |
| Colour | yes | display sRGB, 0 to 1; base colour only, no higher spherical harmonics |
| Scale | no | linear scale along three axes |
| Lifetime | no | two state numbers, `first` and `last` |

Playback time `t` maps to the state coordinate `f = (t - start) * rate`. Position, opacity and colour are interpolated linearly between states `floor(f)` and `floor(f) + 1`. Rotation is interpolated linearly along the shorter path and then normalized. A slot is drawn while `first <= f < last`. The covariance is `R · diag(scale²) · Rᵀ`, where `R` is the usual rotation matrix of the quaternion.

## File layout

Everything is little-endian.

| Offset | Length | Content |
|---|---|---|
| 0 | 8 | magic `89 4F 34 44 0D 0A 1A 0A` |
| 8 | 4 | `u32` version, currently 1 |
| 12 | 4 | `u32` length of the index in bytes |
| 16 | 8 | `u64` offset of the index in the file |
| 24 | … | window data and audio data, located by the index |

The index is UTF-8 JSON:

```json
{
  "format": "omlin-gaussian-tracks",
  "version": 1,
  "duration": 37.5417,
  "colorSpace": "srgb",
  "generator": "omlin o4d",
  "upAxis": "-y",
  "windows": [
    { "start": 0.0, "rate": 24.0, "states": 33, "slots": 113123, "offset": 24, "length": 7224000 }
  ],
  "audio": { "codec": "mp3", "offset": 120824000, "length": 1505280, "start": 0.0, "gain": 1.0 }
}
```

- `windows` is in time order. The first `start` is 0, and every later `start` equals the end of the window before it. `duration` equals the end of the last window. `offset` and `length` locate the window data in the file, in bytes.
- `colorSpace` is always `srgb` in version 1.
- `generator` names the tool that wrote the file and `source` says where the content came from. Both are descriptive text and may be left out.
- `audio` may be left out. `codec` names the encoding of the payload, which is stored as is. `start` is the scene time, in seconds, of the payload's time zero. `gain` is a linear volume multiplier.
- `upAxis` may be left out. It is one of `+x`, `+y`, `+z`, `-x`, `-y`, `-z` and gives the direction that is up in file coordinates. `+y` is shown as is. `-y` is the 3DGS convention, and a viewer turns the scene 180° about Z. With Z or X up, the viewer makes a quarter turn. A file without `upAxis` is `-y`, except that older files whose `generator` is `omlin convert_to_o4d` are `+y`. New files should state `upAxis`.
- Readers ignore fields they do not know.

## Window data

Window data is a sequence of **streams**. Each stream starts with a 24-byte header:

| Offset | Type | Meaning |
|---|---|---|
| 0 | `u8` | attribute: 1 lifetime, 2 scale, 3 base rotation, 4 position, 5 rotation, 6 opacity, 7 colour |
| 1 | `u8` | channel number |
| 2 | `u8` | bytes per symbol, 1 to 4 |
| 3 | `u8` | compression: 0 none, 1 zlib, 2 xz (LZMA2) |
| 4 | `u8` | 0 one value per slot; 1 cosine transform coefficients along time |
| 5 | `u8` | 0 no prediction; 1 differences along slot order |
| 6 | `u16` | reserved, written as 0 |
| 8 | `f64` | quantization step |
| 16 | `u32` | number of symbols |
| 20 | `u32` | compressed length |

The compressed data follows the header. Readers use the length to skip attributes they do not know. Every channel of attributes 1 to 7 must appear exactly once.

A **symbol** is a signed integer. It is zigzag coded (`(v << 1) ^ (v >> 63)`) and the results are laid out in byte planes: the lowest byte of every symbol, then the next byte of every symbol, and so on.

**Per-slot streams** (attributes 1 to 3) hold `slots` symbols. A value is `symbol × step`.

- Lifetime: channel 0 is `first` and channel 1 is `last`, with step 1 and `0 <= first < last <= states - 1`.
- Scale: three channels holding the natural logarithm of the scale.
- Base rotation: four channels xyzw, normalized after reading.

**Track streams** (attributes 4 to 7) hold `states × slots` symbols: every slot of coefficient 0, then every slot of coefficient 1, and so on. If prediction is 1, take the running sum along slot order within each coefficient first. Multiplying by the step gives the coefficients `X[k]`, and the inverse of the orthonormal DCT-II gives the value at each state:

```
x[s] = Σ_k c_k · X[k] · cos(π · (s + 0.5) · k / states)
c_0 = sqrt(1 / states), c_k = sqrt(2 / states) for k > 0
```

- Position: three channels xyz.
- Rotation: four channels xyzw holding a turn `r` relative to the base rotation. After normalizing `r` at each state, the rotation of the slot is `r ⊗ base` (Hamilton product).
- Opacity: one channel, clamped to 0 to 1.
- Colour: three channels `Y`, `Co`, `Cg`, with `R = Y + Co - Cg`, `G = Y + Cg`, `B = Y - Co - Cg`, clamped to 0 to 1.

States outside a slot's lifetime carry no meaning. A writer holds the nearest valid value there.

## What the writer does

None of this is part of the format, and readers do not depend on it. The reference writer does the following:

- It sorts slots by the Morton code of their mean position in the window. Gaussians that are close in space end up close in the file, which makes the position differences along slot order small.
- It leaves out slots whose opacity never exceeds 1/255 in the window.
- It keeps the sign of each quaternion continuous over time, then stores the turn relative to the quantized base rotation, so the quantization error of the base rotation does not reach the result.
- Its default steps are 0.0002 scene units for position (0.2 mm when the scene is in metres), 0.024 for rotation, 0.03 for opacity, 0.02 for colour and 1/64 for log scale.

A browser's built-in `DecompressionStream` inflates zlib but not xz, so files meant for the web should use zlib streams. [`python/repack_zlib.py`](python/repack_zlib.py) rewrites xz streams as zlib without changing any sample.

## Origin and limits

The container, the fields and the stream layout were designed for Omlin and are not taken from another file format. The techniques are common public methods: fixed-rate sampling, the discrete cosine transform, uniform quantization, zigzag coding, byte planes, DEFLATE and LZMA, and Morton ordering.

- We have not done a patent search.
- The right to use the file format is not the right to use the content. The licence of a scene or soundtrack inside an `.o4d` depends on where that content came from.
