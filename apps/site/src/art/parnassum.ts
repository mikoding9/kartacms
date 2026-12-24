/*
 * The entrance picture, after Paul Klee's "Ad Parnassum" (1932): the same
 * painting as the product's sign-in page (apps/karta-app/web/src/brand/
 * Parnassum.tsx), on a canvas so that the light can move over a few thousand
 * dabs. The dabs fade out behind the words.
 */
import { HUES, random, WHEAT } from "./palette";

const STEP = 20;
const GROUND = "#2b1f17";
/** Below this width the words are above the mountain, not beside it. */
const NARROW = 832;

interface Dab {
  x: number;
  y: number;
  size: number;
  angle: number;
  tone: number;
  alpha: number;
  delay: number;
  phase: number;
}

const smooth = (low: number, high: number, value: number) => {
  const t = Math.min(1, Math.max(0, (value - low) / (high - low)));
  return t * t * (3 - 2 * t);
};

/** Paints the canvas, and returns a function that turns its motion on or off. */
export function parnassum(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) return () => {};
  const c = context;

  let width = 0;
  let height = 0;
  let dabs: Dab[] = [];
  let peak = { x: 0, y: 0 };
  const light = { x: 0, y: 0 };
  const target = { x: 0, y: 0 };
  let pointer = false;
  let moving = false;
  let visible = true;
  let frame = 0;
  let last = 0;
  let clock = 0;

  function compose() {
    const box = canvas.getBoundingClientRect();
    width = box.width;
    height = box.height;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    c.setTransform(scale, 0, 0, scale, 0, 0);

    const narrow = width < NARROW;
    const next = random(41);
    peak = narrow ? { x: width * 0.56, y: height - 210 } : { x: width * 0.74, y: height * 0.36 };
    light.x = target.x = peak.x + 70;
    light.y = target.y = peak.y - 60;
    pointer = false;

    const diagonal = Math.hypot(width, height);
    dabs = [];
    for (let row = 0; row * STEP < height + STEP; row++) {
      for (let col = 0; col * STEP < width + STEP; col++) {
        const x = col * STEP + (row % 2) * (STEP / 2) + (next() - 0.5) * 4;
        const y = row * STEP + (next() - 0.5) * 4;
        const mountain = y > peak.y && Math.abs(x - peak.x) < (y - peak.y) * 0.8;
        const clear = narrow
          ? smooth(height - 380, height - 240, y)
          : smooth(width * 0.4, width * 0.62, x);
        dabs.push({
          x,
          y,
          size: STEP * (0.6 + next() * 0.22),
          angle: (next() - 0.5) * 0.5,
          tone: mountain ? 0.42 + next() * 0.4 : 0.12 + next() * 0.5,
          alpha: (0.6 + next() * 0.4) * (0.07 + 0.93 * clear),
          delay: (Math.hypot(x - peak.x, y - peak.y) / diagonal) * 1300,
          phase: next() * Math.PI * 2,
        });
      }
    }
  }

  function outline(progress: number) {
    const spread = (height - peak.y) * 0.8;
    const door = Math.min(24, spread * 0.1);
    const line = (points: [number, number][], length: number) => {
      c.setLineDash([length, length]);
      c.lineDashOffset = length * (1 - progress);
      c.beginPath();
      for (const [x, y] of points) c.lineTo(x, y);
      c.stroke();
    };
    c.save();
    c.strokeStyle = WHEAT;
    c.lineJoin = "round";
    c.lineWidth = 4;
    c.globalAlpha = 0.9;
    line(
      [
        [peak.x - spread, height],
        [peak.x, peak.y],
        [peak.x + spread, height],
      ],
      spread * 3.3,
    );
    c.lineWidth = 3;
    line(
      [
        [peak.x - door, height],
        [peak.x - door, height - door * 4],
        [peak.x + door, height - door * 4],
        [peak.x + door, height],
      ],
      door * 10,
    );
    c.restore();
  }

  function draw(time: number) {
    c.globalAlpha = 1;
    c.fillStyle = GROUND;
    c.fillRect(0, 0, width, height);
    const reach = Math.min(380, width * 0.45);
    for (const dab of dabs) {
      const arrived = smooth(dab.delay, dab.delay + 700, time);
      if (arrived === 0) continue;
      const glow = Math.max(0, 1 - Math.hypot(dab.x - light.x, dab.y - light.y) / reach);
      const tone = dab.tone + 0.16 - glow * 0.55 + Math.sin(time / 1400 + dab.phase) * 0.03;
      const hue = Math.min(HUES.length - 1, Math.max(0, Math.floor(tone * HUES.length)));
      const size = dab.size * (0.4 + 0.6 * arrived) * (1 + glow * 0.18);
      c.save();
      c.translate(dab.x, dab.y);
      c.rotate(dab.angle);
      c.globalAlpha = Math.min(1, dab.alpha * (0.85 + glow * 0.4)) * arrived;
      c.fillStyle = HUES[hue] as string;
      c.beginPath();
      c.roundRect(-size / 2, -size / 2, size, size, size * 0.25);
      c.fill();
      c.restore();
    }
    outline(smooth(500, 2400, time));
  }

  function tick(now: number) {
    frame = requestAnimationFrame(tick);
    // Thirty pictures a second are enough for a slow light.
    if (now - last < 32) return;
    clock += Math.min(100, now - last);
    last = now;
    if (!pointer) {
      target.x = peak.x + Math.sin(clock / 5200) * width * 0.16;
      target.y = peak.y - 40 + Math.cos(clock / 4100) * 90;
    }
    light.x += (target.x - light.x) * 0.06;
    light.y += (target.y - light.y) * 0.06;
    draw(clock);
  }

  function update() {
    cancelAnimationFrame(frame);
    if (moving && visible) {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    } else if (!moving) {
      // The finished picture, standing still.
      clock = Math.max(clock, 6000);
      draw(clock);
    }
  }

  compose();
  const room = canvas.parentElement ?? canvas;
  room.addEventListener("pointermove", (event) => {
    if (event.pointerType !== "mouse") return;
    const box = canvas.getBoundingClientRect();
    pointer = true;
    target.x = event.clientX - box.left;
    target.y = event.clientY - box.top;
  });
  room.addEventListener("pointerleave", () => {
    pointer = false;
  });
  new ResizeObserver(() => {
    const box = canvas.getBoundingClientRect();
    if (box.width === width && box.height === height) return;
    compose();
    update();
  }).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? true;
    update();
  }).observe(canvas);

  return (on: boolean) => {
    moving = on;
    update();
  };
}
