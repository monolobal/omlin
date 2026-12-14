# O4D

O4D 是 [Omlin](https://monolobal.github.io/omlin/) 保存动态高斯场景的文件格式，扩展名 `.o4d`。这个目录公开它的规范、参考实现和测试文件。

O4D is the file format [Omlin](https://monolobal.github.io/omlin/) uses for Gaussian scenes that move. This directory holds the specification, a reference implementation and test files. The specification is available in [English](SPEC.md).

## 格式是什么样的

一个场景分成首尾相接的时间窗口。窗口里每个高斯占一个固定槽位，位置、旋转、不透明度和颜色按固定速率采样，缩放不变。采样值沿时间做余弦变换，量化之后用 zlib 或 xz 压缩。文件可以带一段声音。

完整的定义在规范里：

- [SPEC.zh-CN.md](SPEC.zh-CN.md)，中文
- [SPEC.md](SPEC.md)，英文

## 目录里有什么

| 路径 | 内容 |
|---|---|
| `python/o4d.py` | 参考实现，能写也能读。需要 Python 3.9 以上和 NumPy。 |
| `python/repack_zlib.py` | 把文件里的 xz 流改成 zlib，给浏览器用。采样值不变。 |
| `python/make_fixtures.py` | 生成 `fixtures/` 里的测试文件。 |
| `python/check.py` | 解码测试文件，和 `expected.json` 对照。 |
| `fixtures/` | 两个很小的 `.o4d`，以及参考实现从中读出的数值。 |
| `js/check.mjs` | 用浏览器解码器解 `plain.o4d`，和 `expected.json` 对照。 |
| [`../decode.js`](../decode.js) | [光丝播放器](https://monolobal.github.io/omlin/silk.html)使用的浏览器解码器。只读 zlib 流和不压缩的流。 |

## 读一份文件

```python
import o4d

index = o4d.read_index("fixtures/motion.o4d")
print(index["duration"], len(index["windows"]))

window = o4d.read_window("fixtures/motion.o4d", index, 0)
# position (states, slots, 3)，rotation (states, slots, 4) xyzw，
# opacity (states, slots)，color (states, slots, 3)，scale (slots, 3)，first、last (slots,)
print(window["position"].shape)
```

## 写一份文件

```python
import o4d

writer = o4d.Writer("scene.o4d", generator="my tool", up_axis="-y")
blob, slots = o4d.encode_window(position, rotation, opacity, color, scale, first, last)
writer.add_window(blob, slots, states=position.shape[0], rate=24.0)
writer.close()
```

`encode_window` 的参数形状和上面读出来的一样。它会丢掉始终看不见的槽位，所以要把返回的 `slots` 交给 `add_window`。相邻两个窗口的时间首尾相接：前一个窗口的最后一个状态和后一个窗口的第一个状态是同一时刻。

## 测试文件

- `motion.o4d`：三个窗口，分别有 9、9、5 个状态，每秒 8 个状态，xz 流，带一段声音载荷。
- `plain.o4d`：一个窗口，4 个状态，zlib 流，没有声音。
- `expected.json`：参考实现读出的每个窗口的存在区间、缩放，以及每个状态、每个槽位的位置、旋转（xyzw）、不透明度和颜色。

在仓库根目录运行：

```bash
python3 o4d/python/check.py
node o4d/js/check.mjs
```

别的语言写的读取端可以用同样的办法检验：解码这两个文件，和 `expected.json` 对照。

## 这里没有的

Omlin 应用里的 Swift 读取端和 Metal 播放代码没有放在这里。

## 许可

- 代码：`python/`、`js/` 和仓库根目录的 `decode.js`，用 [MIT 许可证](LICENSE)。
- 规范文档和 `fixtures/` 里的测试文件：用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。

这份许可只覆盖上面列出的文件。仓库里的其他内容不在其中，包括介绍页、图片和 `models/` 里的光丝模型。

版权所有 © 2026 Monolobal（北京独白天下科技有限公司）。

我们没有做过专利检索。文件格式的使用权也不等于内容的使用权：一份 `.o4d` 里的场景和声音，授权取决于内容的来源。
