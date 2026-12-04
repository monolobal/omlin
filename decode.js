// SPDX-License-Identifier: MIT
// Browser decoder for Omlin .o4d (version 1).
//
// The file is the format in o4d/SPEC.md. Streams are zlib, which is what
// DecompressionStream can inflate. Inverse DCT of one time sample runs in a
// small SIMD WebAssembly loop so a window stays ahead of playback.

const MAGIC = [0x89, 0x4f, 0x34, 0x44, 0x0d, 0x0a, 0x1a, 0x0a];
const LIFE = 1, SCALE = 2, BASE = 3, POS = 4, ROT = 5, OPA = 6, COL = 7;

function uleb(n) {
  const out = [];
  while (true) {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n) out.push(byte | 0x80);
    else { out.push(byte); return out; }
  }
}

function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

// idct(slots, kCount, basis, coeff, out, stride)
// out[n] += basis[k] * coeff[k * stride + n], four lanes at a time.
// `stride` is a multiple of 4 and every row is 16-byte aligned.
function makeIdctModule() {
  const locals = [...uleb(2), ...uleb(4), 0x7f, ...uleb(1), 0x7d];
  const body = [
    // k = 0
    0x41, 0x00, 0x21, 0x06,
    0x02, 0x40,
    0x03, 0x40,
    // if (k >= kCount) break
    0x20, 0x06, 0x20, 0x01, 0x4e, 0x0d, 0x01,
    // b = basis[k]
    0x20, 0x02, 0x20, 0x06, 0x41, 0x02, 0x74, 0x6a, 0x2a, 0x02, 0x00, 0x21, 0x0a,
    // src = coeff + k * stride * 4
    0x20, 0x03, 0x20, 0x06, 0x20, 0x05, 0x6c, 0x41, 0x02, 0x74, 0x6a, 0x21, 0x08,
    // dst = out; n = 0
    0x20, 0x04, 0x21, 0x09,
    0x41, 0x00, 0x21, 0x07,
    0x02, 0x40,
    0x03, 0x40,
    0x20, 0x07, 0x20, 0x05, 0x4e, 0x0d, 0x01,
    // v128.store dst, load(dst) + splat(b) * load(src)
    0x20, 0x09,
    0x20, 0x09, 0xfd, 0x00, 0x04, 0x00,
    0x20, 0x0a, 0xfd, 0x13,
    0x20, 0x08, 0xfd, 0x00, 0x04, 0x00,
    0xfd, 0xe6, 0x01,
    0xfd, 0xe4, 0x01,
    0xfd, 0x0b, 0x04, 0x00,
    // src += 16; dst += 16; n += 4; continue
    0x20, 0x08, 0x41, 0x10, 0x6a, 0x21, 0x08,
    0x20, 0x09, 0x41, 0x10, 0x6a, 0x21, 0x09,
    0x20, 0x07, 0x41, 0x04, 0x6a, 0x21, 0x07,
    0x0c, 0x00,
    0x0b,
    0x0b,
    // k++ ; continue
    0x20, 0x06, 0x41, 0x01, 0x6a, 0x21, 0x06,
    0x0c, 0x00,
    0x0b,
    0x0b,
    0x0b,
  ];
  const code = [...uleb(body.length + locals.length), ...locals, ...body];
  const type = [0x60, ...uleb(6), 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, ...uleb(0)];
  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [...uleb(1), ...type]),
    ...section(3, [...uleb(1), 0x00]),
    ...section(5, [...uleb(1), 0x00, 0x01]),
    ...section(7, [
      ...uleb(2),
      ...uleb(6), 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
      ...uleb(4), 0x69, 0x64, 0x63, 0x74, 0x00, 0x00,
    ]),
    ...section(10, [...uleb(1), ...code]),
  ]);
  return new WebAssembly.Module(bytes);
}

let idctModule = null;
function idctReady() {
  if (!idctModule) idctModule = makeIdctModule();
  return new WebAssembly.Instance(idctModule);
}

function align16(n) {
  return (n + 15) & ~15;
}

export function upOf(index) {
  const named = index.upAxis;
  if (named === "+y" || named === "+x" || named === "+z" || named === "-x" || named === "-y" || named === "-z") return named;
  return index.generator === "omlin convert_to_o4d" ? "+y" : "-y";
}

// Turn file coordinates into the viewer's Y-up frame.
// -y is a half turn about Z, the same one the app applies when upAxis is -y.
function orient(up, x, y, z) {
  switch (up) {
    case "+y": return [x, y, z];
    case "-y": return [-x, -y, z];
    case "+z": return [x, z, -y];
    case "-z": return [x, -z, y];
    case "+x": return [-y, x, z];
    case "-x": return [y, -x, z];
    default: return [-x, -y, z];
  }
}

function orientQuat(up, x, y, z, w) {
  // q' = qTurn ⊗ q. The turns match GaussianSourceFrame.
  const s = Math.SQRT1_2;
  switch (up) {
    case "+y": return [x, y, z, w];
    case "-y": return mulQuat(0, 0, 1, 0, x, y, z, w);
    case "+z": return mulQuat(-s, 0, 0, s, x, y, z, w);
    case "-z": return mulQuat(s, 0, 0, s, x, y, z, w);
    case "+x": return mulQuat(0, 0, s, s, x, y, z, w);
    case "-x": return mulQuat(0, 0, -s, s, x, y, z, w);
    default: return mulQuat(0, 0, 1, 0, x, y, z, w);
  }
}

function mulQuat(ax, ay, az, aw, bx, by, bz, bw) {
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function parseIndex(bytes) {
  if (MAGIC.some((value, i) => bytes[i] !== value)) throw new Error("这不是 O4D 文件");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(8, true);
  if (version !== 1) throw new Error("这份 O4D 的版本不是 1");
  const length = view.getUint32(12, true);
  const offset = Number(view.getBigUint64(16, true));
  const index = JSON.parse(new TextDecoder().decode(bytes.subarray(offset, offset + length)));
  if (!index.windows?.length) throw new Error("这份 O4D 没有时间窗口");
  return index;
}

async function inflate(payload, codec) {
  if (codec === 0) return payload;
  if (codec !== 1) throw new Error("网页播放只接受 zlib 打包的 O4D");
  const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function unzigzag(raw, width, symbols) {
  const out = new Float64Array(symbols);
  const place = [1, 256, 65536, 16777216];
  for (let i = 0; i < symbols; i++) {
    let zig = 0;
    for (let plane = 0; plane < width; plane++) zig += raw[plane * symbols + i] * place[plane];
    const mag = Math.floor(zig / 2);
    out[i] = (zig & 1) ? -mag - 1 : mag;
  }
  return out;
}

function readStreams(buffer) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const jobs = [];
  let cursor = 0;
  while (cursor + 24 <= buffer.length) {
    const attribute = view.getUint8(cursor);
    const channel = view.getUint8(cursor + 1);
    const width = view.getUint8(cursor + 2);
    const codec = view.getUint8(cursor + 3);
    const kind = view.getUint8(cursor + 4);
    const prediction = view.getUint8(cursor + 5);
    const step = view.getFloat64(cursor + 8, true);
    const symbols = view.getUint32(cursor + 16, true);
    const length = view.getUint32(cursor + 20, true);
    cursor += 24;
    const payload = buffer.subarray(cursor, cursor + length);
    cursor += length;
    jobs.push({ attribute, channel, width, codec, kind, prediction, step, symbols, payload });
  }
  return Promise.all(jobs.map(async (job) => {
    const raw = await inflate(job.payload, job.codec);
    if (raw.length !== job.symbols * job.width) throw new Error("O4D 码流长度和文件头不一致");
    job.values = unzigzag(raw, job.width, job.symbols);
    return job;
  }));
}

export class TrackFile {
  constructor(bytes) {
    this.bytes = bytes;
    this.index = parseIndex(bytes);
    this.up = upOf(this.index);
    const windows = this.index.windows;
    this.maxSlots = Math.max(...windows.map((w) => w.slots));
    this.maxStates = Math.max(...windows.map((w) => w.states));
    this.stride = (this.maxSlots + 3) & ~3;
    const instance = idctReady();
    this.idct = instance.exports.idct;
    this.memory = instance.exports.memory;
    const coeffBytes = 11 * this.maxStates * this.stride * 4;
    const bytesNeeded = align16(1024 + this.stride * 4) + coeffBytes + 65536;
    const pages = Math.ceil(bytesNeeded / 65536);
    const have = this.memory.buffer.byteLength / 65536;
    if (pages > have) this.memory.grow(pages - have);
    this.basisAt = 0;
    this.outAt = 1024;
    this.coeffAt = align16(this.outAt + this.stride * 4);
    this.channelAt = Array.from({ length: 11 }, (_, i) => this.coeffAt + i * this.maxStates * this.stride * 4);
    this.scratch = [0, 1, 2, 3].map(() => new Float32Array(this.maxSlots));
  }

  summary() {
    return {
      duration: this.index.duration,
      generator: this.index.generator || "",
      up: this.up,
      windows: this.index.windows.map((w) => ({
        start: w.start, rate: w.rate, states: w.states, slots: w.slots,
      })),
    };
  }

  heap() {
    return new Float32Array(this.memory.buffer);
  }

  storeChannel(slot, values, states, slots, prediction, step) {
    const heap = this.heap();
    const base = this.channelAt[slot] >> 2;
    const stride = this.stride;
    for (let k = 0; k < states; k++) {
      const src = k * slots;
      const dst = base + k * stride;
      if (prediction) {
        let acc = 0;
        for (let n = 0; n < slots; n++) {
          acc += values[src + n];
          heap[dst + n] = acc * step;
        }
      } else {
        for (let n = 0; n < slots; n++) heap[dst + n] = values[src + n] * step;
      }
      for (let n = slots; n < stride; n++) heap[dst + n] = 0;
    }
  }

  idctState(slot, state, states, slots, into) {
    const heap = this.heap();
    const basis = heap.subarray(this.basisAt >> 2, (this.basisAt >> 2) + states);
    for (let k = 0; k < states; k++) {
      const c = k === 0 ? Math.sqrt(1 / states) : Math.sqrt(2 / states);
      basis[k] = c * Math.cos(Math.PI * (state + 0.5) * k / states);
    }
    const out = this.outAt >> 2;
    heap.fill(0, out, out + this.stride);
    this.idct(slots, states, this.basisAt, this.channelAt[slot], this.outAt, this.stride);
    into.set(this.heap().subarray(out, out + slots));
  }

  async prepare(windowIndex) {
    const entry = this.index.windows[windowIndex];
    const blob = this.bytes.subarray(entry.offset, entry.offset + entry.length);
    const streams = await readStreams(blob);
    const byKey = new Map(streams.map((s) => [`${s.attribute}:${s.channel}`, s]));
    const need = (attribute, channel) => {
      const found = byKey.get(`${attribute}:${channel}`);
      if (!found) throw new Error("O4D 少了一路数据");
      return found;
    };
    const slots = entry.slots;
    const states = entry.states;
    let cosine = 0;
    const takeCosine = (attribute, channel) => {
      const stream = need(attribute, channel);
      if (stream.kind !== 1) throw new Error("O4D 的轨迹不是余弦系数");
      this.storeChannel(cosine, stream.values, states, slots, stream.prediction, stream.step);
      cosine += 1;
    };
    for (let channel = 0; channel < 3; channel++) takeCosine(POS, channel);
    for (let channel = 0; channel < 4; channel++) takeCosine(ROT, channel);
    takeCosine(OPA, 0);
    for (let channel = 0; channel < 3; channel++) takeCosine(COL, channel);

    const per = (attribute, channel) => {
      const stream = need(attribute, channel);
      if (stream.kind !== 0 || stream.values.length !== slots) throw new Error("O4D 的常量数据和槽位数不一致");
      const out = new Float32Array(slots);
      for (let n = 0; n < slots; n++) out[n] = stream.values[n] * stream.step;
      return out;
    };
    const scale = new Float32Array(slots * 3);
    for (let channel = 0; channel < 3; channel++) {
      const axis = per(SCALE, channel);
      for (let n = 0; n < slots; n++) scale[n * 3 + channel] = Math.exp(axis[n]);
    }
    const base = new Float32Array(slots * 4);
    const bx = per(BASE, 0), by = per(BASE, 1), bz = per(BASE, 2), bw = per(BASE, 3);
    for (let n = 0; n < slots; n++) {
      let x = bx[n], y = by[n], z = bz[n], w = bw[n];
      let len = Math.hypot(x, y, z, w);
      if (len < 1e-8) { x = 0; y = 0; z = 0; w = 1; len = 1; }
      const o = n * 4;
      base[o] = x / len; base[o + 1] = y / len; base[o + 2] = z / len; base[o + 3] = w / len;
    }
    const first = per(LIFE, 0);
    const last = per(LIFE, 1);
    let fullLife = true;
    for (let n = 0; n < slots; n++) {
      if (first[n] > 0.5 || last[n] < states - 1.5) { fullLife = false; break; }
    }
    return { slots, states, start: entry.start, rate: entry.rate, scale, base, first, last, fullLife };
  }

  // One time sample. `prepared` is the object from prepare().
  sample(prepared, state) {
    const { slots, states, base } = prepared;
    const sx = this.scratch[0], sy = this.scratch[1], sz = this.scratch[2];
    this.idctState(0, state, states, slots, sx);
    this.idctState(1, state, states, slots, sy);
    this.idctState(2, state, states, slots, sz);
    const pos = new Float32Array(slots * 3);
    const up = this.up;
    for (let n = 0; n < slots; n++) {
      const p = orient(up, sx[n], sy[n], sz[n]);
      pos[n * 3] = p[0]; pos[n * 3 + 1] = p[1]; pos[n * 3 + 2] = p[2];
    }
    const rx = this.scratch[0], ry = this.scratch[1], rz = this.scratch[2], rw = this.scratch[3];
    this.idctState(3, state, states, slots, rx);
    this.idctState(4, state, states, slots, ry);
    this.idctState(5, state, states, slots, rz);
    this.idctState(6, state, states, slots, rw);
    const quat = new Float32Array(slots * 4);
    for (let n = 0; n < slots; n++) {
      let x = rx[n], y = ry[n], z = rz[n], w = rw[n];
      let len = Math.hypot(x, y, z, w);
      if (len < 1e-8) { x = 0; y = 0; z = 0; w = 1; len = 1; }
      x /= len; y /= len; z /= len; w /= len;
      const o = n * 4;
      const turned = mulQuat(x, y, z, w, base[o], base[o + 1], base[o + 2], base[o + 3]);
      const faced = orientQuat(up, turned[0], turned[1], turned[2], turned[3]);
      len = Math.hypot(faced[0], faced[1], faced[2], faced[3]) || 1;
      quat[o] = faced[0] / len; quat[o + 1] = faced[1] / len; quat[o + 2] = faced[2] / len; quat[o + 3] = faced[3] / len;
    }
    const opacity = this.scratch[0];
    const cy = this.scratch[1], co = this.scratch[2], cg = this.scratch[3];
    this.idctState(7, state, states, slots, opacity);
    this.idctState(8, state, states, slots, cy);
    this.idctState(9, state, states, slots, co);
    this.idctState(10, state, states, slots, cg);
    const rgba = new Uint8Array(slots * 4);
    for (let n = 0; n < slots; n++) {
      const y = cy[n], o = co[n], g = cg[n];
      const r = Math.min(1, Math.max(0, y + o - g));
      const gc = Math.min(1, Math.max(0, y + g));
      const b = Math.min(1, Math.max(0, y - o - g));
      const a = Math.min(1, Math.max(0, opacity[n]));
      const o4 = n * 4;
      rgba[o4] = Math.round(r * 255);
      rgba[o4 + 1] = Math.round(gc * 255);
      rgba[o4 + 2] = Math.round(b * 255);
      rgba[o4 + 3] = Math.round(a * 255);
    }
    return { pos, quat, rgba };
  }
}

// File-space sample used by the node check. Skips the viewer orientation.
export function fileSpaceSample(track, prepared, state) {
  const saved = track.up;
  track.up = "+y";
  const sample = track.sample(prepared, state);
  track.up = saved;
  return sample;
}
