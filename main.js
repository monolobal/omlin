import { createRenderer, mixFrame } from "./render.js";

const params = new URLSearchParams(location.search);
const still = params.has("still");
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const canvas = document.querySelector("#stage");
const statusEl = document.querySelector("#status");
const clockEl = document.querySelector("#clock");
const phaseEl = document.querySelector("#phase");
const scrub = document.querySelector("#scrub");
const playBtn = document.querySelector("#play");
const pointsEl = document.querySelector("#points");
const secondsEl = document.querySelector("#seconds");

let soundtrack = null;
let soundtrackStart = 0;
let soundtrackBlocked = false;

let renderer = null;
try {
  renderer = createRenderer(canvas);
} catch (error) {
  statusEl.textContent = error.message || "画面没有准备好";
}
const worker = new Worker(new URL("./decode-worker.js", import.meta.url), { type: "module" });

let summary = null;
let playing = !reduced && !still;
let scrubbing = false;
let time = Number(params.get("t") || 0);
let summaryReady = false;
const records = [];
const asked = new Set();
let urgentSent = -1;
const mixed = {};
let frames = 0;
let autoYaw = 0.22;
let userYaw = 0;
let pitch = 0.06;
let dragging = false;
let holdAuto = 0;
let pointerX = 0;
let pointerY = 0;
let lastTick = performance.now();

if (!renderer) statusEl.textContent = "这个浏览器没有 WebGL2，下面仍是光丝的画面。";

function setPlaying(next) {
  playing = next;
  playBtn.textContent = playing ? "暂停" : "播放";
  playBtn.setAttribute("aria-pressed", playing ? "true" : "false");
}

function phase(t) {
  if (t < 3) return "停在笔画上";
  if (t < 7.5) return "流向光球";
  if (t < 11.3) return "绕着光球";
  if (t < 14.2) return "写回字母";
  return "回到起点";
}

function windowIndex(t) {
  const list = summary.windows;
  let index = 0;
  for (let i = 0; i < list.length; i++) if (list[i].start <= t) index = i;
  return index;
}

function ask(w, urgent) {
  if (!summary || w < 0 || w >= summary.windows.length) return;
  if (!asked.has(w) || urgent) worker.postMessage({ cmd: "need", w, urgent });
  asked.add(w);
}

function drop(w) {
  if (!asked.has(w)) return;
  asked.delete(w);
  records[w] = null;
  if (urgentSent === w) urgentSent = -1;
  worker.postMessage({ cmd: "release", w });
}

function syncNeeds() {
  if (!summary) return;
  const count = summary.windows.length;
  const w = windowIndex(time);
  const next = (w + 1) % count;
  if (urgentSent !== w) {
    urgentSent = w;
    ask(w, true);
  } else ask(w, false);
  ask(next, false);
  for (let i = 0; i < count; i++) if (i !== w && i !== next) drop(i);
}

worker.onmessage = (event) => {
  const msg = event.data;
  if (msg.cmd === "ready") {
    summary = msg.summary;
    summaryReady = true;
    const seconds = Math.round(summary.duration);
    scrub.max = String(summary.duration);
    secondsEl.textContent = String(seconds);
    const slots = summary.windows[0]?.slots || 0;
    pointsEl.textContent = slots.toLocaleString("zh-CN");
    statusEl.textContent = "正在解码光丝";
    syncNeeds();
  } else if (msg.cmd === "window") {
    if (!asked.has(msg.w)) return;
    records[msg.w] = {
      scale: msg.scale, first: msg.first, last: msg.last, fullLife: msg.fullLife,
      states: msg.states, start: msg.start, rate: msg.rate, slots: msg.slots,
      samples: Array(msg.states).fill(null),
    };
  } else if (msg.cmd === "state") {
    const rec = records[msg.w];
    if (!rec || msg.state >= rec.samples.length) return;
    rec.samples[msg.state] = { pos: msg.pos, quat: msg.quat, rgba: msg.rgba };
  } else if (msg.cmd === "progress") {
    if (!frames) statusEl.textContent = `正在解码，第 ${msg.w + 1} 段`;
  } else if (msg.cmd === "audio") {
    attachSoundtrack(msg);
  } else if (msg.cmd === "error") {
    statusEl.textContent = msg.message;
  }
};

function attachSoundtrack(msg) {
  const type = msg.codec === "mp3" ? "audio/mpeg" : "audio/mp4";
  soundtrack = new Audio(URL.createObjectURL(new Blob([msg.bytes], { type })));
  soundtrack.preload = "auto";
  const gain = Number(msg.gain);
  soundtrack.volume = Number.isFinite(gain) ? Math.min(1, Math.max(0, gain)) : 1;
  soundtrackStart = Number(msg.start) || 0;
}

function syncSoundtrack() {
  const audio = soundtrack;
  if (!audio || !summary || !Number.isFinite(audio.duration)) return;
  const local = time - soundtrackStart;
  const audible = playing && !scrubbing && local >= 0 && local < audio.duration - 0.02;
  if (!audible) {
    if (!audio.paused) audio.pause();
    return;
  }
  const drifted = Math.abs(audio.currentTime - local) > 0.15;
  if (audio.paused || drifted) {
    if (drifted) audio.currentTime = local;
    if (soundtrackBlocked) return;
    audio.play().catch(() => { soundtrackBlocked = true; });
  }
}

function unlockSoundtrack() {
  if (!soundtrackBlocked) return;
  soundtrackBlocked = false;
  syncSoundtrack();
}

async function readBody(response, onBytes) {
  const reader = response.body.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    onBytes(value.byteLength);
  }
  return chunks;
}

async function loadModel() {
  const manifest = await fetch("models/parts.json");
  if (!manifest.ok) throw new Error("没有读到光丝模型");
  const { total, parts } = await manifest.json();
  const chunks = [];
  let loaded = 0;
  const mb = (total / 1048576).toFixed(0);
  for (const name of parts) {
    const response = await fetch("models/" + name);
    if (!response.ok) throw new Error("没有读到光丝模型");
    chunks.push(...await readBody(response, (n) => {
      loaded += n;
      statusEl.textContent = `正在下载光丝，${Math.min(100, Math.round(loaded / total * 100))}%（约 ${mb} MB）`;
    }));
  }
  const all = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  statusEl.textContent = "正在解码光丝";
  worker.postMessage({ cmd: "open", buffer: all.buffer }, [all.buffer]);
}

function frameAt(t) {
  const w = windowIndex(t);
  const info = summary.windows[w];
  const rec = records[w];
  if (!rec) return null;
  const f = Math.min(info.states - 1.0001, Math.max(0, (t - info.start) * info.rate));
  const i0 = Math.floor(f);
  const i1 = Math.min(info.states - 1, i0 + 1);
  const a = rec.samples[i0];
  const b = rec.samples[i1] || a;
  if (!a || !b) return null;
  mixFrame(a, b, i1 === i0 ? 0 : f - i0, rec.fullLife, rec.first, rec.last, f, mixed);
  return { frame: mixed, scale: rec.scale };
}

function canShow(t) {
  if (!summary) return false;
  const wrapped = t >= summary.duration ? t - summary.duration : t;
  const w = windowIndex(wrapped);
  const info = summary.windows[w];
  const rec = records[w];
  if (!rec) return false;
  const f = Math.min(info.states - 1.0001, Math.max(0, (wrapped - info.start) * info.rate));
  const i0 = Math.floor(f);
  const i1 = Math.min(info.states - 1, i0 + 1);
  return Boolean(rec.samples[i0] && rec.samples[i1]);
}

function tick(now) {
  const dt = Math.min(0.05, (now - lastTick) / 1000);
  lastTick = now;
  if (playing && !scrubbing && summary) {
    let next = time + dt;
    if (next >= summary.duration) next -= summary.duration;
    if (canShow(time) && canShow(next)) time = next;
  }
  if (summary) syncNeeds();
  syncSoundtrack();
  holdAuto = Math.max(0, holdAuto - dt);
  if (!dragging && holdAuto === 0 && !reduced && !still) autoYaw += dt * 0.16;
  const shown = summary ? Math.min(time, summary.duration) : 0;
  if (!scrubbing) scrub.value = String(shown);
  clockEl.textContent = formatTime(shown);
  phaseEl.textContent = summary ? phase(shown) : "";
  if (renderer && summary) {
    const sample = frameAt(time >= summary.duration ? 0 : time);
    if (sample) {
      renderer.draw(sample.frame, sample.scale, autoYaw + userYaw, pitch);
      frames += 1;
      window.__frames = frames;
      if (frames === 1) {
        document.querySelector(".stage")?.classList.add("live");
        statusEl.textContent = "";
      }
      if (still && frames > 2) window.__ready = 1;
    }
  }
  requestAnimationFrame(tick);
}

function formatTime(t) {
  const total = Math.max(0, t);
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

playBtn.addEventListener("click", () => { unlockSoundtrack(); setPlaying(!playing); });
document.querySelector("#closer").addEventListener("click", () => renderer?.zoom(0.86));
document.querySelector("#farther").addEventListener("click", () => renderer?.zoom(1.16));
scrub.addEventListener("pointerdown", () => { scrubbing = true; });
scrub.addEventListener("input", () => { time = Number(scrub.value); });
scrub.addEventListener("pointerup", () => { scrubbing = false; });
scrub.addEventListener("change", () => { scrubbing = false; time = Number(scrub.value); });

canvas.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  if (event.pointerType !== "mouse") return;
  dragging = true;
  pointerX = event.clientX;
  pointerY = event.clientY;
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener("pointermove", (event) => {
  if (!dragging) return;
  userYaw -= (event.clientX - pointerX) * 0.005;
  pitch = Math.max(-0.55, Math.min(0.7, pitch + (event.clientY - pointerY) * 0.0035));
  pointerX = event.clientX;
  pointerY = event.clientY;
  holdAuto = 2.5;
});
canvas.addEventListener("pointerup", () => { dragging = false; });
canvas.addEventListener("pointercancel", () => { dragging = false; });

window.addEventListener("keydown", (event) => {
  if (event.code !== "Space" || event.target !== document.body) return;
  event.preventDefault();
  unlockSoundtrack();
  setPlaying(!playing);
});
window.addEventListener("pointerdown", unlockSoundtrack);
window.addEventListener("resize", () => renderer?.resize());

setPlaying(playing);
loadModel().catch((error) => { statusEl.textContent = error.message || "模型没有载入"; });
requestAnimationFrame(tick);
