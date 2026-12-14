const byId = id => document.getElementById(id);
const en = document.documentElement.lang === "en";

// Keep existing links to a particular frame of the O4D demo working.
const params = new URLSearchParams(location.search);
if (params.has("still") || params.has("t")) {
  if (en) params.set("lang", "en");
  location.replace("silk.html?" + params.toString());
}

const menu = document.querySelector(".menu");
const nav = byId("nav");
function setMenu(open) {
  menu.setAttribute("aria-expanded", String(open));
  nav.classList.toggle("open", open);
  menu.querySelector("path").setAttribute("d", open ? "M5 5l14 14M5 19 19 5" : "M3 8h18M3 16h18");
}
menu.addEventListener("click", () => setMenu(!nav.classList.contains("open")));
document.addEventListener("click", event => {
  if (!menu.contains(event.target)) setMenu(false);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && nav.classList.contains("open")) {
    setMenu(false);
    menu.focus();
  }
});

const ambient = byId("ambient");
const toggle = byId("toggle");
const launch = byId("launch");
const seek = byId("seek");
const player = byId("player");
const movie = byId("movie");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
let animate = !reduced.matches && !navigator.connection?.saveData;
let onScreen = false;

function syncAmbient() {
  if (animate && onScreen && !player.open && !launch.open && !document.hidden) {
    ambient.play().catch(() => {}); // The poster and manual play control remain available.
  } else {
    ambient.pause();
  }
}
function updateToggle() {
  toggle.querySelector("use").setAttribute("href", ambient.paused ? "#play" : "#pause");
  toggle.setAttribute("aria-label", ambient.paused
    ? (en ? "Play animation" : "播放光丝动画")
    : (en ? "Pause animation" : "暂停光丝动画"));
}
function updateProgress() {
  if (!Number.isFinite(ambient.duration)) return;
  seek.hidden = false;
  seek.max = ambient.duration;
  seek.value = ambient.currentTime;
  seek.style.setProperty("--played", (100 * ambient.currentTime / ambient.duration) + "%");
  byId("stamp").textContent = "0:" + String(Math.floor(ambient.currentTime)).padStart(2, "0");
}
ambient.addEventListener("loadedmetadata", updateProgress);
ambient.addEventListener("timeupdate", updateProgress);
seek.addEventListener("input", () => {
  ambient.currentTime = Number(seek.value);
  updateProgress();
});
byId("notify").addEventListener("click", event => {
  if (!launch.showModal || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  launch.showModal();
  syncAmbient();
});
launch.addEventListener("close", syncAmbient);
toggle.hidden = false;
toggle.addEventListener("click", () => {
  animate = ambient.paused;
  syncAmbient();
});
ambient.addEventListener("play", updateToggle);
ambient.addEventListener("pause", updateToggle);
reduced.addEventListener("change", () => {
  animate = !reduced.matches && !navigator.connection?.saveData;
  syncAmbient();
});
new IntersectionObserver(([entry]) => {
  onScreen = entry.isIntersecting;
  syncAmbient();
}).observe(ambient);
document.addEventListener("visibilitychange", syncAmbient);

const reel = byId("reel");
const clips = [...reel.querySelectorAll("a")];
function updateArrows() {
  byId("back").disabled = reel.scrollLeft <= 1;
  byId("forward").disabled = reel.scrollLeft + reel.clientWidth >= reel.scrollWidth - 1;
}
function scrollClip(direction) {
  const step = clips[1].offsetLeft - clips[0].offsetLeft;
  reel.scrollBy({ left: step * direction });
}
byId("back").addEventListener("click", () => scrollClip(-1));
byId("forward").addEventListener("click", () => scrollClip(1));
reel.addEventListener("scroll", updateArrows, { passive: true });
new ResizeObserver(updateArrows).observe(reel);

let current = 0;
let continuous = false;
function showClip(index) {
  current = (index + clips.length) % clips.length;
  const clip = clips[current];
  byId("clip-title").textContent = clip.querySelector("strong").textContent;
  byId("clip-text").textContent = clip.dataset.description;
  byId("counter").textContent = (current + 1) + " / " + clips.length;
  movie.src = clip.href;
  movie.play().catch(() => {}); // Native controls allow manual playback.
}

function watch(link, index, all) {
  link.addEventListener("click", event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !player.showModal) return;
    event.preventDefault();
    player.showModal();
    syncAmbient();
    continuous = all;
    showClip(index);
  });
}
watch(byId("watch"), 0, true);
clips.forEach((clip, index) => watch(clip, index, false));
movie.addEventListener("ended", () => {
  if (continuous && current < clips.length - 1) showClip(current + 1);
});
movie.addEventListener("error", () => {
  if (player.open) byId("clip-text").textContent = en
    ? "Unable to load this video. Check your connection or try another clip."
    : "视频暂时无法加载。请检查网络，或选择另一段演示。";
});
byId("previous").addEventListener("click", () => showClip(current - 1));
byId("next").addEventListener("click", () => showClip(current + 1));
byId("exit").addEventListener("click", () => player.close());
player.addEventListener("click", event => {
  if (event.target !== player) return;
  const bounds = player.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right ||
      event.clientY < bounds.top || event.clientY > bounds.bottom) player.close();
});
player.addEventListener("keydown", event => {
  if (event.target === movie) return; // Let the video controls handle seeking.
  if (event.key === "ArrowLeft") showClip(current - 1);
  if (event.key === "ArrowRight") showClip(current + 1);
});
player.addEventListener("close", () => {
  movie.pause();
  movie.removeAttribute("src");
  movie.load();
  syncAmbient();
});
