import { PHONE_WIDTH } from "@karta/job-types/map-page";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isKartaUrl, tokenHeader } from "../map/transformRequest.ts";

/** Whether the page is as narrow as a phone: the page itself, not the window. */
export function usePhone(root: RefObject<HTMLElement | null>): boolean {
  const [phone, setPhone] = useState(false);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = () => {
      // Without a layout (tests, a hidden frame) nothing is known.
      if (element.offsetWidth > 0) setPhone(element.offsetWidth < PHONE_WIDTH);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [root]);
  return phone;
}

/**
 * How to get the file of an uploaded font (D-204). `images` is where the page's pictures
 * are: under `/api/` it is a draft's page, whose reader is signed in.
 */
export async function fetchFont(
  images: string,
  id: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<ArrayBuffer> {
  const own = images.startsWith("/api/");
  const url = own ? `/api/fonts/${id}/file` : images.replace(/images\/$/, `fonts/${id}`);
  const answer = await fetchImpl(url, {
    credentials: own ? "same-origin" : "omit",
    headers: tokenHeader(url, token),
  });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return answer.arrayBuffer();
}

/**
 * Where the page's pictures are. Those of a private map need the map's token,
 * which an `<img>` can't send: they are fetched, once each.
 */
export function usePictures(
  base: string | null,
  getToken: () => string | undefined,
  fetchImpl: typeof fetch,
): (name: string) => string | Promise<string> {
  const fetched = useRef(new Map<string, Promise<string>>());
  const latest = useRef({ getToken, fetchImpl });
  latest.current = { getToken, fetchImpl };
  useEffect(() => {
    const all = fetched.current;
    return () => {
      for (const url of all.values()) void url.then(URL.revokeObjectURL, () => {});
      all.clear();
    };
  }, []);
  return useCallback(
    (name) => {
      const url = `${base ?? ""}${name}`;
      const token = latest.current.getToken();
      // The preview's come with the session; what isn't Karta's own never gets the token.
      if (!token || !isKartaUrl(url)) return url;
      const known = fetched.current.get(name);
      if (known) return known;
      const loading = latest.current
        .fetchImpl(url, { headers: tokenHeader(url, token), credentials: "omit" })
        .then(async (answer) => {
          if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
          return URL.createObjectURL(await answer.blob());
        });
      loading.catch(() => fetched.current.delete(name));
      fetched.current.set(name, loading);
      return loading;
    },
    [base],
  );
}
