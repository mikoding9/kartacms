/*
 * Motion on the landing page. It is off when the system asks for less motion,
 * and with the "Pause motion" button, which is remembered. Pictures further
 * down start when they are first seen. Without this script they simply play.
 */
import { parnassum } from "./parnassum";

const KEY = "karta-motion";
const root = document.documentElement;
const less = window.matchMedia("(prefers-reduced-motion: reduce)");
const button = document.querySelector<HTMLButtonElement>("[data-motion-button]");
const canvas = document.querySelector<HTMLCanvasElement>("[data-parnassum]");
const paint = canvas ? parnassum(canvas) : () => {};

function stored() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

let on = stored() ? stored() === "on" : !less.matches;

function apply() {
  root.dataset.motion = on ? "on" : "off";
  paint(on);
  if (button) {
    button.hidden = false;
    button.textContent = on ? "Pause motion" : "Play motion";
  }
}

const art = document.querySelectorAll("[data-art]");
const seen = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries) {
      // Entrances wait for the first look; loops rest while out of sight.
      target.classList.toggle("wait", !isIntersecting);
    }
  },
  { threshold: 0.2 },
);
for (const picture of art) {
  picture.classList.add("wait");
  seen.observe(picture);
}

button?.addEventListener("click", () => {
  on = !on;
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    // Not remembered, but it still works on this page.
  }
  apply();
});
less.addEventListener("change", () => {
  if (stored()) return;
  on = !less.matches;
  apply();
});

for (const row of document.querySelectorAll(".pictured")) {
  row.addEventListener("pointerenter", () => {
    for (const animation of row.getAnimations({ subtree: true })) {
      if (animation.playState === "running") continue;
      animation.currentTime = 0;
      animation.play();
    }
  });
}

const face = document.querySelector("[data-senecio]");
const pupils = document.querySelectorAll<SVGGElement>("[data-pupil]");
window.addEventListener("pointermove", (event) => {
  if (!face || !on) return;
  const box = face.getBoundingClientRect();
  if (box.top > window.innerHeight || box.bottom < 0) return;
  const x = event.clientX - (box.left + box.width / 2);
  const y = event.clientY - (box.top + box.height * 0.43);
  const far = Math.max(1, Math.hypot(x, y));
  const pull = Math.min(1, far / 160);
  for (const pupil of pupils) {
    pupil.style.transform = `translate(${(x / far) * 9 * pull}px, ${(y / far) * 4 * pull}px)`;
  }
});

const ticket = document.querySelector<HTMLElement>("[data-ticket]");
const room = ticket?.closest("section");
function lean(x: number, y: number) {
  ticket?.style.setProperty("--x", x.toFixed(3));
  ticket?.style.setProperty("--y", y.toFixed(3));
}
room?.addEventListener("pointermove", (event) => {
  if (!on || event.pointerType === "touch") return;
  const box = room.getBoundingClientRect();
  lean(
    ((event.clientX - box.left) / box.width) * 2 - 1,
    ((event.clientY - box.top) / box.height) * 2 - 1,
  );
});
room?.addEventListener("pointerleave", () => lean(0, 0));

apply();
