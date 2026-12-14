import { createRenderer, mixFrame } from "./render.js";

const params = new URLSearchParams(location.search);
const still = params.has("still");
const english = document.documentElement.lang === "en";
const text = (zh, en) => english ? en : zh;
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const canvas = document.querySelector("#stage");
const statusEl = document.querySelector("#status");
const clockEl = document.querySelector("#clock");
const phaseEl = document.querySelector("#phase");
const scrub = document.querySelector("#scrub");
const playBtn = document.querySelector("#play");
const pointsEl = document.querySelector("#points");
const secondsEl = document.querySelector("#seconds");
const controls = document.querySelector("#controls");
const muteBtn = document.querySelector("#mute");
const volume = document.querySelector("#volume");
const stage = document.querySelector(".stage");

let soundtrack = null;
let soundtrackStart = 0;
let soundOn = false;
let lastVolume = 100;

let renderer = null;
let worker = null;
const loading = new AbortController();

let summary = null;
let playing = !reduced && !still;
let scrubbing = false;
let time = Number(params.get("t") || 0);
let dirty = true;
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

function fail(message) {
  if (loading.signal.aborted) return;
  loading.abort();
  worker?.terminate();
  soundtrack?.pause();
  stage.classList.remove("live");
  controls.hidden = true;
  statusEl.textContent = message;
  document.querySelector("#retry").hidden = false;
}

function label(button, text, pressed) {
  button.title = text;
  button.setAttribute("aria-label", text);
  button.setAttribute("aria-pressed", String(pressed));
}

function setPlaying(next) {
  playing = next;
  label(playBtn, playing ? text("暂停", "Pause") : text("播放", "Play"), playing);
  syncSoundtrack();
}

function phase(t) {
  if (t < 3) return text("停在笔画上", "Lettering");
  if (t < 7.5) return text("流向光球", "Gathering");
  if (t < 11.3) return text("绕着光球", "Orbiting");
  if (t < 14.2) return text("写回字母", "Retracing");
  return text("回到起点", "Returning");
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

function handleMessage(event) {
  const msg = event.data;
  if (msg.cmd === "ready") {
    summary = msg.summary;
    time = Number.isFinite(time) ? Math.min(summary.duration, Math.max(0, time)) : 0;
    scrub.max = String(summary.duration);
    secondsEl.textContent = formatTime(summary.duration);
    const slots = summary.windows[0]?.slots || 0;
    pointsEl.textContent = slots.toLocaleString(document.documentElement.lang);
    statusEl.textContent = text("正在解码光丝", "Decoding Silk Signature…");
    // The worker preloads these windows on open, even for a deep link.
    asked.add(0);
    asked.add(1);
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
    if (!frames) statusEl.textContent = text(`正在解码，第 ${msg.w + 1} 段`, `Decoding segment ${msg.w + 1}…`);
  } else if (msg.cmd === "audio") {
    attachSoundtrack(msg);
  } else if (msg.cmd === "error") {
    fail(text("光丝解码失败，请换用支持解压缩的新版浏览器。", "Unable to decode Silk Signature. Try a newer browser that supports decompression."));
  }
}

function attachSoundtrack(msg) {
  const type = msg.codec === "mp3" ? "audio/mpeg" : "audio/mp4";
  soundtrack = new Audio(URL.createObjectURL(new Blob([msg.bytes], { type })));
  soundtrack.preload = "auto";
  const gain = Number(msg.gain);
  if (Number.isFinite(gain) && gain > 0) lastVolume = Math.min(100, Math.round(100 * gain));
  soundtrackStart = Number(msg.start) || 0;
  soundtrack.addEventListener("loadedmetadata", () => {
    muteBtn.disabled = volume.disabled = false;
  });
  soundtrack.addEventListener("error", () => {
    muteBtn.disabled = volume.disabled = true;
    label(muteBtn, text("当前浏览器不支持这段配乐", "Your browser can’t play this soundtrack."), false);
  });
}

function syncSoundtrack() {
  const audio = soundtrack;
  if (!audio || !summary || !Number.isFinite(audio.duration) || loading.signal.aborted) return;
  const local = time - soundtrackStart;
  const audible = soundOn && playing && !scrubbing && !document.hidden &&
    canShow(time) && local >= 0 && local < audio.duration - 0.02;
  if (!audible) {
    if (!audio.paused) audio.pause();
    return;
  }
  const drifted = Math.abs(audio.currentTime - local) > 0.15;
  if (audio.paused || drifted) {
    if (drifted) audio.currentTime = local;
    if (audio.paused) audio.play().catch((error) => {
      if (error.name !== "AbortError") setVolume(0);
    });
  }
}

function setVolume(value) {
  soundOn = value > 0;
  if (soundOn) lastVolume = value;
  volume.value = String(value);
  soundtrack.volume = value / 100;
  label(muteBtn, soundOn ? text("静音", "Mute") : text("开启配乐", "Play music"), soundOn);
  syncSoundtrack();
}

async function loadModel() {
  const { signal } = loading;
  const manifest = await fetch("models/parts.json", { signal });
  if (!manifest.ok) throw new Error(text("没有读到光丝模型", "Silk model unavailable"));
  const { total, parts } = await manifest.json();
  const all = new Uint8Array(total);
  let loaded = 0;
  const mb = (total / 1048576).toFixed(0);
  for (const name of parts) {
    const response = await fetch("models/" + name, { signal });
    if (!response.ok) throw new Error(text("没有读到光丝模型", "Silk model unavailable"));
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      all.set(value, loaded);
      loaded += value.byteLength;
      const percent = Math.round(loaded / total * 100);
      const progress = english ? `Loading Silk Signature · ${percent}% of ${mb} MB` : `正在载入光丝 · ${percent}%（约 ${mb} MB）`;
      if (statusEl.textContent !== progress) statusEl.textContent = progress;
    }
  }
  if (loaded !== total) throw new Error(text("光丝模型下载不完整", "Incomplete Silk model download"));
  statusEl.textContent = text("正在解码光丝", "Decoding Silk Signature…");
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
  if (loading.signal.aborted) return;
  requestAnimationFrame(tick);
  const dt = Math.min(0.05, (now - lastTick) / 1000);
  lastTick = now;
  if (!summary || (!playing && !dirty && frames > 2)) return;
  if (playing && !scrubbing) {
    let next = time + dt;
    if (next >= summary.duration) next -= summary.duration;
    if (canShow(time) && canShow(next)) time = next;
  }
  syncNeeds();
  syncSoundtrack();
  holdAuto = Math.max(0, holdAuto - dt);
  if (frames && playing && !scrubbing && !dragging && holdAuto === 0 && !reduced && !still) autoYaw += dt * 0.16;
  if (!scrubbing) scrub.value = String(time);
  const clock = formatTime(time);
  if (clockEl.textContent !== clock) {
    clockEl.textContent = clock;
    scrub.setAttribute("aria-valuetext", clock + " / " + secondsEl.textContent);
  }
  const currentPhase = phase(time);
  if (phaseEl.textContent !== currentPhase) phaseEl.textContent = currentPhase;
  const sample = frameAt(time);
  if (!sample) return;
  renderer.draw(sample.frame, sample.scale, autoYaw + userYaw, pitch);
  dirty = false;
  window.__frames = ++frames;
  if (frames === 1) {
    stage.classList.add("live");
    statusEl.textContent = "";
    controls.hidden = false;
  }
  if (still && frames > 2) window.__ready = 1;
}

function formatTime(t) {
  const total = Math.max(0, t);
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function zoom(factor) {
  renderer.zoom(factor);
  dirty = true;
}
playBtn.addEventListener("click", () => setPlaying(!playing));
muteBtn.addEventListener("click", () => setVolume(soundOn ? 0 : lastVolume));
volume.addEventListener("input", () => setVolume(Number(volume.value)));
document.querySelector("#closer").addEventListener("click", () => zoom(0.86));
document.querySelector("#farther").addEventListener("click", () => zoom(1.16));
scrub.addEventListener("pointerdown", () => { scrubbing = true; });
scrub.addEventListener("input", () => {
  time = Number(scrub.value);
  dirty = true;
});
scrub.addEventListener("pointerup", () => { scrubbing = false; });
scrub.addEventListener("pointercancel", () => { scrubbing = false; });
scrub.addEventListener("change", () => { scrubbing = false; });

canvas.addEventListener("pointerdown", (event) => {
  if (!event.isPrimary || event.button !== 0) return;
  dragging = true;
  pointerX = event.clientX;
  pointerY = event.clientY;
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener("pointermove", (event) => {
  if (!dragging || !event.isPrimary) return;
  dirty = true;
  userYaw -= (event.clientX - pointerX) * 0.005;
  pitch = Math.max(-0.55, Math.min(0.7, pitch + (event.clientY - pointerY) * 0.0035));
  pointerX = event.clientX;
  pointerY = event.clientY;
  holdAuto = 2.5;
});
canvas.addEventListener("lostpointercapture", () => { dragging = false; });
canvas.addEventListener("webglcontextlost", () => fail(text("图形渲染已中断。请重新载入光丝。", "Rendering stopped. Reload to try again.")));

window.addEventListener("keydown", (event) => {
  if (event.code !== "Space" || controls.hidden || event.target.closest("button, a")) return;
  event.preventDefault();
  if (!event.repeat) setPlaying(!playing);
});
window.addEventListener("resize", () => { dirty = true; });
document.addEventListener("visibilitychange", syncSoundtrack);

function start() {
  statusEl.textContent = text("正在准备光丝", "Preparing Silk Signature…");
  if (!window.DecompressionStream) return fail(text("浏览器不支持解压缩，已显示静帧。", "Showing a still image because your browser doesn’t support decompression."));
  try {
    renderer = createRenderer(canvas);
    if (!renderer) return fail(text("浏览器不支持 WebGL 2，已显示静帧。", "Showing a still image because WebGL 2 is unavailable."));
    worker = new Worker(new URL("./decode-worker.js", import.meta.url), { type: "module" });
  } catch {
    return fail(text("无法启动三维播放器，当前显示光丝静帧。", "The 3D player couldn’t start. Showing a still image."));
  }
  worker.onmessage = handleMessage;
  worker.onerror = () => fail(text("无法启动光丝解码器。", "Unable to start the Silk decoder."));
  setPlaying(playing);
  loadModel().catch(() => fail(text("光丝模型加载失败，请检查网络连接。", "Unable to load Silk Signature. Check your connection and try again.")));
  requestAnimationFrame(tick);
}
start();
