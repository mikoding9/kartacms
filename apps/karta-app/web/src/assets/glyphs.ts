/**
 * The glyph files that maps draw labels from (/pub/fonts/<font>/<range>.pbf), read here
 * to draw a sample of a font as a label would look (D-198). Each file holds 256
 * characters as signed distance fields, drawn for a text size of 24 px.
 */

export interface Glyph {
  /** (width + 6) × (height + 6) bytes, or empty for a space. */
  bitmap: Uint8Array;
  width: number;
  height: number;
  left: number;
  /** From the font's top line down to the glyph's, negated. */
  top: number;
  advance: number;
}

/** The size the glyphs are made for, and the blank edge around each. */
const EM = 24;
const BORDER = 3;
/** The distance value on an outline, and how much of it a pixel of the glyph is. */
const EDGE = 0.75;
const PER_PIXEL = 1 / 8;
/** Below the top line, about where these files have the baseline. */
const BASELINE = 26;

/** The fields of a protocol buffer message: number, and a number or bytes. */
function* fields(bytes: Uint8Array): Generator<[number, number | Uint8Array]> {
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 1; ; shift *= 128) {
      const byte = bytes[at++];
      if (byte === undefined) throw new Error("The glyph file ends too soon.");
      value += (byte & 127) * shift;
      if (byte < 128) return value;
    }
  };
  while (at < bytes.length) {
    const key = varint();
    if (key % 8 === 0) yield [key >> 3, varint()];
    else if (key % 8 === 2) {
      const length = varint();
      yield [key >> 3, bytes.subarray(at, at + length)];
      at += length;
    } else throw new Error("Not a glyph file.");
  }
}

const signed = (value: number) => (value % 2 ? -(value + 1) / 2 : value / 2);

/** The glyphs of a file by code point. */
export function parseGlyphs(file: Uint8Array): Map<number, Glyph> {
  const glyphs = new Map<number, Glyph>();
  for (const [stackField, stack] of fields(file)) {
    if (stackField !== 1 || typeof stack === "number") continue;
    for (const [field, message] of fields(stack)) {
      if (field !== 3 || typeof message === "number") continue;
      const values: number[] = [];
      let bitmap: Uint8Array = new Uint8Array();
      for (const [n, value] of fields(message)) {
        if (typeof value === "number") values[n] = value;
        else if (n === 2) bitmap = value;
      }
      glyphs.set(values[1] ?? 0, {
        bitmap,
        width: values[3] ?? 0,
        height: values[4] ?? 0,
        left: signed(values[5] ?? 0),
        top: signed(values[6] ?? 0),
        advance: values[7] ?? 0,
      });
    }
  }
  return glyphs;
}

const loaded = new Map<string, Promise<Map<number, Glyph> | null>>();

/** One file, kept for the visit; null when there is none, and then maps use the device's font. */
function loadRange(font: string, range: number): Promise<Map<number, Glyph> | null> {
  const url = `/pub/fonts/${encodeURIComponent(font)}/${range * 256}-${range * 256 + 255}.pbf`;
  let file = loaded.get(url);
  if (!file) {
    file = fetch(url, { credentials: "omit" })
      .then(async (response) => {
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`Glyphs request failed (${response.status}).`);
        return parseGlyphs(new Uint8Array(await response.arrayBuffer()));
      })
      .catch((error: unknown) => {
        loaded.delete(url);
        throw error;
      });
    loaded.set(url, file);
  }
  return file;
}

/**
 * What MapLibre draws with the reader's own font, whatever the label's font has
 * (unicode_properties.g.ts): Chinese, Japanese and Korean, and the scripts whose letters
 * join into one shape, from Devanagari to Myanmar and Khmer.
 */
const DEVICE_FONT =
  /[\u0900-\u11ff\u1700-\u17ff\u1900-\u194f\u19e0-\u1aaf\u1b00-\u1c4f\u2e80-\u2fdf\u3000-\ua4c6\ua800-\ua82f\ua880-\ua8ff\ua930-\uaaff\uabc0-\ud7fb\uf900-\ufad9\uff00-\uffef]/;

/** A letter with loose marks is one character, which a map draws whole. */
const charactersOf = (text: string) =>
  [...new Intl.Segmenter().segment(text)].map(({ segment }) => segment);

function drawnByDevice(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  const single = character.length === String.fromCodePoint(code).length;
  return !single || code > 0xffff || DEVICE_FONT.test(character);
}

/** The characters that no font here changes, each once. */
export const deviceCharacters = (text: string): string[] => [
  ...new Set(charactersOf(text).filter(drawnByDevice)),
];

/** A character of a sample: one of the font's glyphs, one for the device's font, or none. */
export type SamplePart =
  { kind: "glyph"; text: string; glyph: Glyph } | { kind: "device" | "missing"; text: string };

/** How a map would draw the text in the font, character by character. */
export async function sampleParts(font: string, text: string): Promise<SamplePart[]> {
  return Promise.all(
    charactersOf(text).map(async (character): Promise<SamplePart> => {
      if (drawnByDevice(character)) return { kind: "device", text: character };
      const code = character.codePointAt(0) ?? 0;
      const glyphs = await loadRange(font, code >> 8);
      if (!glyphs) return { kind: "device", text: character };
      const glyph = glyphs.get(code);
      return glyph
        ? { kind: "glyph", text: character, glyph }
        : { kind: "missing", text: character };
    }),
  );
}

/** Adds the glyph to `alpha` (width × height), its top line at `y`, `scale` times its own size. */
export function drawGlyph(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  glyph: Glyph,
  x: number,
  y: number,
  scale: number,
): void {
  const columns = glyph.width + 2 * BORDER;
  const rows = glyph.height + 2 * BORDER;
  if (glyph.bitmap.length < columns * rows) return;
  const x0 = x + (glyph.left - BORDER) * scale;
  const y0 = y + (-glyph.top - BORDER) * scale;
  const at = (column: number, row: number) =>
    column < 0 || row < 0 || column >= columns || row >= rows
      ? 0
      : (glyph.bitmap[row * columns + column] ?? 0);
  const right = Math.min(width, Math.ceil(x0 + columns * scale));
  const bottom = Math.min(height, Math.ceil(y0 + rows * scale));
  for (let py = Math.max(0, Math.floor(y0)); py < bottom; py++) {
    const v = (py + 0.5 - y0) / scale - 0.5;
    const row = Math.floor(v);
    for (let px = Math.max(0, Math.floor(x0)); px < right; px++) {
      const u = (px + 0.5 - x0) / scale - 0.5;
      const column = Math.floor(u);
      const top = at(column, row) * (1 - u + column) + at(column + 1, row) * (u - column);
      const low = at(column, row + 1) * (1 - u + column) + at(column + 1, row + 1) * (u - column);
      const distance = (top * (1 - v + row) + low * (v - row)) / 255 - EDGE;
      const cover = Math.max(0, Math.min(1, (distance / PER_PIXEL) * scale + 0.5)) * 255;
      const i = py * width + px;
      if (cover > (alpha[i] ?? 0)) alpha[i] = cover;
    }
  }
}

export interface SamplePicture {
  /** A picture whose opacity is the text, for a CSS mask. */
  url: string;
  width: number;
  height: number;
}

/** The sample at `size` px, or null where the browser can't draw. */
export function drawSample(parts: SamplePart[], size: number): SamplePicture | null {
  const ratio = Math.max(2, window.devicePixelRatio || 1);
  const scale = (size / EM) * ratio;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const deviceFont = `${size * ratio}px sans-serif`;
  context.font = deviceFont;
  const pad = 2 * ratio;
  let x = pad;
  const placed = parts.map((part) => {
    const start = x;
    if (part.kind === "glyph") x += part.glyph.advance * scale;
    else if (part.kind === "device") x += context.measureText(part.text).width;
    else x += size * 0.6 * ratio;
    return { part, start, end: x };
  });
  canvas.width = Math.max(1, Math.ceil(x + pad));
  canvas.height = Math.ceil(size * 1.6 * ratio);
  // A new size clears the canvas and its settings.
  context.font = deviceFont;
  const top = size * 0.05 * ratio;
  const baseline = top + BASELINE * scale;
  for (const { part, start, end } of placed) {
    if (part.kind === "device") context.fillText(part.text, start, baseline);
    else if (part.kind === "missing") {
      const box = size * 0.7 * ratio;
      context.lineWidth = ratio;
      context.strokeStyle = "rgb(0 0 0 / 0.4)";
      context.strokeRect(start + ratio, baseline - box, end - start - 2 * ratio, box);
    }
  }
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const alpha = new Uint8ClampedArray(canvas.width * canvas.height);
  for (const { part, start } of placed) {
    if (part.kind === "glyph") {
      drawGlyph(alpha, canvas.width, canvas.height, part.glyph, start, top, scale);
    }
  }
  for (const [i, value] of alpha.entries()) {
    if (value > (image.data[i * 4 + 3] ?? 0)) image.data[i * 4 + 3] = value;
  }
  context.putImageData(image, 0, 0);
  return {
    url: canvas.toDataURL(),
    width: canvas.width / ratio,
    height: canvas.height / ratio,
  };
}
