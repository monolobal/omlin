import { TrackFile } from "./decode.js";

let file = null;
const prepared = new Map();
const done = new Set();
const alive = new Set();
let urgent = 0;
let pumping = false;
let token = 0;

self.onmessage = (event) => {
  const msg = event.data;
  if (msg.cmd === "open") {
    try {
      file = new TrackFile(new Uint8Array(msg.buffer));
      alive.add(0);
      alive.add(1);
      urgent = 0;
      self.postMessage({ cmd: "ready", summary: file.summary() });
      const soundtrack = file.index.audio;
      if (soundtrack && soundtrack.codec && soundtrack.length > 0) {
        const start = soundtrack.offset;
        const end = start + soundtrack.length;
        if (start >= 0 && end <= file.bytes.length) {
          const bytes = file.bytes.slice(start, end);
          self.postMessage({
            cmd: "audio", codec: soundtrack.codec, start: soundtrack.start || 0,
            gain: soundtrack.gain ?? 1, bytes,
          }, [bytes.buffer]);
        }
      }
      pump();
    } catch (error) {
      self.postMessage({ cmd: "error", message: error.message || String(error) });
    }
  } else if (msg.cmd === "need") {
    alive.add(msg.w);
    if (msg.urgent) urgent = msg.w;
    pump();
  } else if (msg.cmd === "release") {
    alive.delete(msg.w);
    done.delete(msg.w);
    const entry = prepared.get(msg.w);
    if (entry) entry.token = -1;
    prepared.delete(msg.w);
  }
};

function nextWindow() {
  if (alive.has(urgent) && !done.has(urgent)) return urgent;
  for (const w of alive) if (!done.has(w)) return w;
  return null;
}

async function pump() {
  if (pumping || !file) return;
  pumping = true;
  try {
    while (alive.size) {
      const w = nextWindow();
      if (w == null) break;
      const mine = ++token;
      const entry = await file.prepare(w);
      if (!alive.has(w)) continue;
      const first = new Int16Array(entry.slots);
      const last = new Int16Array(entry.slots);
      for (let i = 0; i < entry.slots; i++) {
        first[i] = Math.round(entry.first[i]);
        last[i] = Math.round(entry.last[i]);
      }
      self.postMessage({
        cmd: "window", w, slots: entry.slots, states: entry.states,
        start: entry.start, rate: entry.rate, fullLife: entry.fullLife,
        scale: entry.scale, first, last,
      }, [entry.scale.buffer, first.buffer, last.buffer]);
      entry.token = mine;
      prepared.set(w, entry);
      let finished = true;
      for (let state = 0; state < entry.states; state++) {
        if (!alive.has(w) || entry.token !== mine) { finished = false; break; }
        if (urgent !== w && alive.has(urgent) && !done.has(urgent)) { finished = false; break; }
        const sample = file.sample(entry, state);
        if (!alive.has(w) || entry.token !== mine) { finished = false; break; }
        self.postMessage({
          cmd: "state", w, state, pos: sample.pos, quat: sample.quat, rgba: sample.rgba,
        }, [sample.pos.buffer, sample.quat.buffer, sample.rgba.buffer]);
        if (state === 1 || state === entry.states - 1) {
          self.postMessage({ cmd: "progress", w, state, states: entry.states });
        }
      }
      if (finished && alive.has(w) && entry.token === mine) done.add(w);
    }
  } catch (error) {
    self.postMessage({ cmd: "error", message: error.message || String(error) });
  } finally {
    pumping = false;
    if (nextWindow() != null) pump();
  }
}
