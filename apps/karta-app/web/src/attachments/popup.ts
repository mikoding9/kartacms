/**
 * A feature's photos and files in its popup (D-186), for the viewer and the panel's
 * maps. Asked for once the popup is open. They are an extra: whatever goes wrong
 * with the list, the popup stays as it is without them. DOM nodes and text only, as
 * in fields/popup.ts.
 */
import "./popup.css";
import { formatBytes } from "../fields/bytes.ts";
import { openLightbox } from "./lightbox.ts";
import { type Attachment, httpUrl, isPhoto, LIST_MAX_AGE_MS } from "./types.ts";

/** Small pictures shown; the last says how many more there are. */
const MAX_PICTURES = 3;

/** What is used of MapLibre's Popup. */
export interface OpenPopup {
  on: (type: "close", listener: () => void) => unknown;
  getLngLat: () => { lng: number; lat: number };
  setLngLat: (at: { lng: number; lat: number }) => unknown;
}

export interface PopupAttachments {
  /** For the popup's content; empty but for its height until the answer is there. */
  element: HTMLElement;
  /** Asks; call it once the popup is on the map. Closing the popup ends everything. */
  start: (popup: OpenPopup) => void;
}

export function popupAttachments(
  load: (signal: AbortSignal) => Promise<Attachment[]>,
): PopupAttachments {
  const element = document.createElement("div");
  element.className = "karta-popup-attachments karta-popup-attachments-waiting";

  const start = (popup: OpenPopup) => {
    const life = new AbortController();
    const { signal } = life;
    let closeLightbox: (() => void) | undefined;
    popup.on("close", () => {
      life.abort();
      closeLightbox?.();
    });
    // Its side and place come from its height: setting the place works them out again.
    const place = () => popup.setLngLat(popup.getLngLat());
    const ask = async () => {
      const list: unknown = await load(signal);
      if (!Array.isArray(list)) throw new Error("Not a list of attachments");
      return list as Attachment[];
    };

    const show = (list: Attachment[], loadedAt: number) => {
      const photos = list.filter(isPhoto);
      const files = list.filter((a) => a.kind === "pdf" && a.status === "ready" && httpUrl(a.file));
      element.classList.remove("karta-popup-attachments-waiting");
      if (photos.length === 0 && files.length === 0) {
        element.remove();
        return;
      }
      element.setAttribute("role", "group");
      element.setAttribute("aria-label", "Photos and files");
      if (photos.length > 0) {
        element.append(
          pictures(photos, (index, opener) => {
            closeLightbox = openLightbox({
              photos,
              index,
              refresh: ask,
              returnFocus: opener,
              loadedAt,
            });
          }),
        );
      }
      if (files.length > 0) element.append(fileList(files, loadedAt, ask, signal, place));
    };

    ask().then(
      (list) => {
        if (signal.aborted) return;
        try {
          show(list, Date.now());
        } catch {
          // Entries of an unknown shape.
          element.remove();
        }
        place();
      },
      () => {
        if (signal.aborted) return;
        element.remove();
        place();
      },
    );
  };
  return { element, start };
}

function pictures(photos: Attachment[], open: (index: number, opener: HTMLElement) => void) {
  const row = document.createElement("div");
  row.className = "karta-popup-pictures";
  const more = photos.length - MAX_PICTURES;
  photos.slice(0, MAX_PICTURES).forEach((photo, index) => {
    const button = document.createElement("button");
    button.type = "button";
    const last = more > 0 && index === MAX_PICTURES - 1;
    const caption = photo.caption?.trim();
    const name = `Open photo ${index + 1} of ${photos.length}${caption ? `: ${caption}` : ""}`;
    button.setAttribute("aria-label", last ? `${name}, and ${more} more` : name);
    if (caption) button.title = caption;
    button.addEventListener("click", () => open(index, button));

    const instead = document.createElement("span");
    instead.textContent = `Photo ${index + 1}`;
    const small = httpUrl(photo.small);
    if (small) {
      const picture = document.createElement("img");
      picture.alt = "";
      picture.setAttribute("referrerpolicy", "no-referrer");
      picture.addEventListener("error", () => picture.replaceWith(instead));
      picture.src = small;
      button.append(picture);
    } else {
      button.append(instead);
    }
    if (last) {
      const count = document.createElement("span");
      count.className = "karta-popup-more";
      count.textContent = `+${more}`;
      button.append(count);
    }
    row.append(button);
  });
  return row;
}

function fileList(
  files: Attachment[],
  loadedAt: number,
  ask: () => Promise<Attachment[]>,
  signal: AbortSignal,
  place: () => void,
) {
  const list = document.createElement("ul");
  list.className = "karta-popup-files";
  for (const file of files) {
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.textContent = file.filename?.trim() || "File";
    link.href = httpUrl(file.file) ?? "";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const problem = document.createElement("p");
    problem.className = "karta-popup-note";
    problem.setAttribute("role", "alert");

    let asking = false;
    link.addEventListener("click", (event) => {
      if (Date.now() - loadedAt <= LIST_MAX_AGE_MS) return;
      // The address has run out, or is about to: get one that works, then follow it.
      event.preventDefault();
      if (asking) return;
      asking = true;
      problem.remove();
      ask()
        .then((fresh) => {
          if (signal.aborted) return;
          const address = httpUrl(fresh.find((a) => a.id === file.id)?.file);
          if (!address) throw new Error("The file is gone");
          const download = document.createElement("a");
          // In place: a new tab this long after the click may be blocked. It is a download.
          download.href = address;
          download.rel = "noopener noreferrer";
          download.click();
        })
        .catch(() => {
          if (signal.aborted) return;
          item.append(problem);
          problem.textContent = "The file could not be downloaded. Try again.";
          place();
        })
        .finally(() => {
          asking = false;
        });
    });
    item.append(link, ` (${formatBytes(file.size)})`);
    list.append(item);
  }
  return list;
}
