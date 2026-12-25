/**
 * The catalogue's look (D-199): its owner's name, logo, picture and colour. The
 * server puts it into the page's head, so that Karta's logo never shows first.
 * Without it there (the Vite dev server), it is asked for.
 */
import { createContext, useContext, useState } from "react";
import useSWR from "swr";
import { type CatalogueLook, type CataloguePage, getJson } from "./api.ts";

export const DEFAULT_LOOK: CatalogueLook = {
  name: null,
  logoUrl: null,
  logoDarkUrl: null,
  hero: "painting",
  heroUrl: null,
  heroShade: 60,
  accent: null,
  headerLinks: [],
  footerLinks: [],
  signIn: true,
};

const LookContext = createContext<CatalogueLook | null>(DEFAULT_LOOK);
export const LookProvider = LookContext.Provider;

/** Null while it is not known yet. */
export const useLook = (): CatalogueLook | null => useContext(LookContext);

/** The look in the page's head (the server's catalogue/pages.ts), or null. */
export function lookOfPage(page: Document = document): CatalogueLook | null {
  const content = page.querySelector<HTMLMetaElement>('meta[name="karta:look"]')?.content;
  if (!content) return null;
  try {
    return { ...DEFAULT_LOOK, ...(JSON.parse(content) as Partial<CatalogueLook>) };
  } catch {
    return null;
  }
}

/** The look for the whole page. */
export function usePageLook(): CatalogueLook | null {
  const [given] = useState(() => lookOfPage());
  const { data, error } = useSWR<CataloguePage>(given ? null : "/pub/catalogue?limit=1", getJson, {
    shouldRetryOnError: false,
  });
  return given ?? data?.look ?? (error ? DEFAULT_LOOK : null);
}

/** A page's title, with whose catalogue it is, as the server writes it. */
export const pageTitle = (title: string, look: CatalogueLook | null): string =>
  look?.name && look.name !== title ? `${title} · ${look.name}` : title;
