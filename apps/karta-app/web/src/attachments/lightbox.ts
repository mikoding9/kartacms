/**
 * The large view of a feature's photos (D-186): one for the panel, the popups and
 * the viewer, so plain DOM with a native modal <dialog>, which also works in an
 * iframe. Captions are user data and only ever set as text.
 */
import "./lightbox.css";
import { type Attachment, httpUrl, isPhoto, LIST_MAX_AGE_MS } from "./types.ts";

export interface LightboxOptions {
  photos: readonly Attachment[];
  index: number;
  /** Asks for the feature's attachments again, for addresses that still work. */
  refresh: () => Promise<Attachment[]>;
  /** Gets the focus back when the view closes. */
  returnFocus?: HTMLElement | null | undefined;
  /** When `photos` were received (`Date.now()`); without it, just now. */
  loadedAt?: number | undefined;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string) {
  const element = document.createElement(tag);
  element.className = `karta-lightbox${className}`;
  return element;
}

function button(className: string, label: string, sign: string, onClick: () => void) {
  const element = node("button", className);
  element.type = "button";
  element.setAttribute("aria-label", label);
  element.title = label;
  element.textContent = sign;
  element.addEventListener("click", onClick);
  return element;
}

/** Opens the view; returns what closes it. */
export function openLightbox(options: LightboxOptions): () => void {
  let photos = options.photos.filter(isPhoto);
  const wanted = options.photos[options.index];
  let index = Math.max(0, wanted ? photos.indexOf(wanted) : 0);
  let loadedAt = options.loadedAt ?? Date.now();
  // Counts what was asked to be shown: an answer or a picture for an earlier one is dropped.
  let turn = 0;
  let closed = false;

  const dialog = node("dialog", "");
  dialog.setAttribute("aria-label", "Photo");
  const count = node("p", "-count");
  count.setAttribute("aria-live", "polite");
  const stage = node("div", "-stage");
  const caption = node("p", "-caption");
  const previous = button("-previous", "Previous photo", "‹", () => step(-1));
  const next = button("-next", "Next photo", "›", () => step(1));
  const close = button("-close", "Close", "×", () => finish());
  dialog.append(count, close, previous, stage, next, caption);

  const message = (text: string, retry: boolean) => {
    const box = node("div", "-error");
    const line = document.createElement("p");
    line.setAttribute("role", "alert");
    box.append(line);
    if (retry) {
      const again = node("button", "-retry");
      again.type = "button";
      again.textContent = "Try again";
      again.addEventListener("click", () => {
        // The button goes away with the message: keep the focus in the view.
        close.focus();
        void show(true);
      });
      box.append(again);
    }
    stage.replaceChildren(box);
    // Into the page first, then the text: so that it is read out.
    line.textContent = text;
  };

  async function show(refresh: boolean) {
    const mine = ++turn;
    const late = () => closed || mine !== turn;
    const spinner = node("div", "-spinner");
    spinner.setAttribute("role", "status");
    spinner.setAttribute("aria-label", "Loading the photo");
    stage.replaceChildren(spinner);
    describe();

    if (refresh || Date.now() - loadedAt > LIST_MAX_AGE_MS) {
      const id = photos[index]?.id;
      let fresh: Attachment[];
      try {
        fresh = await options.refresh();
      } catch {
        if (!late()) message("The photo could not be loaded.", true);
        return;
      }
      if (late()) return;
      loadedAt = Date.now();
      const list = fresh.filter(isPhoto);
      if (!list.some((item) => item.id === id)) {
        // Removed meanwhile. It keeps its place, so that the others are still beside it.
        photos = photos.flatMap((old) =>
          old.id === id ? old : (list.find((item) => item.id === old.id) ?? []),
        );
        index = photos.findIndex((old) => old.id === id);
        describe();
        message("This photo is no longer available.", true);
        return;
      }
      photos = list;
      index = list.findIndex((item) => item.id === id);
      describe();
    }

    const photo = photos[index];
    const address = httpUrl(photo?.large) ?? httpUrl(photo?.small);
    if (!photo || !address) {
      message("The photo could not be loaded.", true);
      return;
    }
    const picture = node("img", "-picture");
    picture.alt = photo.caption?.trim() || position();
    picture.setAttribute("referrerpolicy", "no-referrer");
    picture.addEventListener("load", () => {
      if (!late()) stage.replaceChildren(picture);
    });
    picture.addEventListener("error", () => {
      if (!late()) message("The photo could not be loaded.", true);
    });
    picture.src = address;
  }

  const position = () => `Photo ${index + 1} of ${photos.length}`;

  function describe() {
    const many = photos.length > 1;
    count.textContent = many ? `${index + 1} of ${photos.length}` : "";
    previous.hidden = !many;
    next.hidden = !many;
    const text = photos[index]?.caption?.trim() ?? "";
    caption.textContent = text;
    caption.hidden = text === "";
  }

  /** Goes round at the ends, so that a focused button never goes dead. */
  function step(by: number) {
    if (photos.length < 2) return;
    index = (index + by + photos.length) % photos.length;
    void show(false);
  }

  function finish() {
    if (closed) return;
    closed = true;
    if (dialog.open) dialog.close();
    dialog.remove();
    if (options.returnFocus?.isConnected) options.returnFocus.focus();
  }

  dialog.addEventListener("keydown", (event) => {
    // The page behind has its own keys: Escape in the editor, arrows on the map.
    event.stopPropagation();
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowLeft") step(-1);
    else if (event.key === "ArrowRight") step(1);
    else return;
    event.preventDefault();
  });
  dialog.addEventListener("click", (event) => {
    // Beside the picture: the dialog fills the window, so its own empty parts count.
    if (event.target === dialog || event.target === stage) finish();
  });
  // Escape closes a modal dialog by itself.
  dialog.addEventListener("close", finish);

  document.body.append(dialog);
  dialog.showModal();
  close.focus();
  void show(false);
  return finish;
}
