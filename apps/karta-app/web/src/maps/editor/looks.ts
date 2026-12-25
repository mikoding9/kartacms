/** Looks to start from (D-204). */
import type { PageLook } from "@karta/job-types/map-page";

export const LOOKS: readonly { name: string; look: PageLook }[] = [
  { name: "Karta", look: {} },
  {
    name: "Clean",
    look: {
      background: "#ffffff",
      text: "#1f2937",
      accent: "#1d4ed8",
      border: "#e5e7eb",
      radius: 10,
      shadow: "m",
    },
  },
  {
    name: "Glass",
    look: {
      background: "#ffffff",
      text: "#111827",
      accent: "#0f766e",
      opacity: 72,
      blur: 14,
      radius: 16,
      shadow: "l",
      font: "outfit",
    },
  },
  {
    name: "Night",
    look: {
      background: "#0f172a",
      text: "#e2e8f0",
      accent: "#38bdf8",
      border: "#1e293b",
      opacity: 92,
      blur: 8,
      radius: 12,
      font: "space-grotesk",
    },
  },
  {
    name: "Paper",
    look: {
      background: "#faf3e3",
      text: "#3b2a20",
      accent: "#8c4a26",
      border: "#d9c7a3",
      radius: 2,
      shadow: "s",
      font: "source-serif-4",
      headingFont: "playfair-display",
    },
  },
  {
    name: "Bold",
    look: {
      background: "#fde047",
      text: "#0a0a0a",
      accent: "#0a0a0a",
      border: "#0a0a0a",
      borderWidth: 3,
      radius: 0,
      shadow: "none",
      font: "space-grotesk",
    },
  },
];
