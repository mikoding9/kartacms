/**
 * The catalogue as it would look (D-199): the public page's own components with the
 * values of the form, in a frame, so that a phone's width is a real one. The frame
 * has no address, which the panel's policy (`frame-src 'none'`) allows. Nothing in
 * it can be clicked.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LuMonitor, LuMoon, LuSmartphone, LuSun } from "react-icons/lu";
import useSWR from "swr";
import type { CatalogueItem, CatalogueLook, CataloguePage } from "../explore/api.ts";
import { CatalogueStill } from "../explore/CataloguePage.tsx";
import styles from "../explore/explore.css?inline";
import markdownStyles from "../fields/markdown.css?inline";
import { useResolvedTheme } from "../theme/theme.ts";
import { Radio, RadioGroup, SEGMENTS } from "../ui/index.tsx";

const WIDTH = { desktop: 1280, phone: 390 } as const;
type Device = keyof typeof WIDTH;

export interface CataloguePreviewProps {
  title: string;
  intro: string | null;
  look: CatalogueLook;
  about: string | null;
  featured: CatalogueItem[];
}

const EMPTY = { total: 0, items: [], keywords: [], counts: { maps: 0, layers: 0 } };

export default function CataloguePreview(own: CataloguePreviewProps) {
  const { data } = useSWR<Omit<CataloguePage, keyof CataloguePreviewProps>>(
    "/api/settings/catalogue/items",
  );
  const [device, setDevice] = useState<Device>("desktop");
  const [theme, setTheme] = useState<"light" | "dark">(useResolvedTheme());
  return (
    <section aria-label="Preview" className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-neutral-900">Preview</h2>
        <div className="flex flex-wrap gap-2">
          <RadioGroup
            aria-label="Screen"
            value={device}
            onValueChange={setDevice}
            className={SEGMENTS}
          >
            <Radio
              variant="segment"
              value="desktop"
              label="Desktop"
              icon={<LuMonitor className="size-4" aria-hidden />}
            />
            <Radio
              variant="segment"
              value="phone"
              label="Phone"
              icon={<LuSmartphone className="size-4" aria-hidden />}
            />
          </RadioGroup>
          <RadioGroup
            aria-label="Theme of the preview"
            value={theme}
            onValueChange={setTheme}
            className={SEGMENTS}
          >
            <Radio
              variant="segment"
              value="light"
              label="Light"
              icon={<LuSun className="size-4" aria-hidden />}
            />
            <Radio
              variant="segment"
              value="dark"
              label="Dark"
              icon={<LuMoon className="size-4" aria-hidden />}
            />
          </RadioGroup>
        </div>
      </div>
      <Frame width={WIDTH[device]} dark={theme === "dark"}>
        <CatalogueStill page={{ ...EMPTY, ...data, ...own }} />
      </Frame>
    </section>
  );
}

/** A page `width` px wide, made smaller to fit. */
function Frame({
  width,
  dark,
  children,
}: {
  width: number;
  dark: boolean;
  children: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [page, setPage] = useState<Document | null>(null);

  useEffect(() => {
    if (!box.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    page?.documentElement.classList.toggle("dark", dark);
  }, [page, dark]);

  const scale = Math.min(1, size.width / width) || 1;
  const adopt = (frame: HTMLIFrameElement | null) => setPage(frame?.contentDocument ?? null);
  return (
    <div
      ref={box}
      className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-neutral-200 bg-neutral-100"
    >
      <iframe
        ref={adopt}
        // Firefox puts a new empty page in once the frame has loaded.
        onLoad={(event) => adopt(event.currentTarget)}
        title="Preview of the catalogue"
        tabIndex={-1}
        className="absolute top-0 left-1/2 origin-top border-0 bg-surface"
        style={{
          width,
          height: size.height / scale,
          transform: `translateX(-50%) scale(${scale})`,
        }}
      />
      {page &&
        createPortal(
          <>
            <style>{styles + markdownStyles}</style>
            <div id="viewer" inert>
              {children}
            </div>
          </>,
          page.body,
        )}
    </div>
  );
}
