/**
 * The frame of the pages outside the session: sign in, invitation, password
 * reset (D-148). The painting fills the left side from md up and becomes a band
 * on top below it; the form sits on the right. When the public catalogue is on,
 * a link to it follows the card.
 */
import { type ReactNode, useEffect } from "react";
import { LuArrowRight } from "react-icons/lu";
import { usePublicCatalogue } from "../api/health.ts";
import { Logo } from "../brand/Logo.tsx";
import { APP_NAME } from "../brand/name.ts";
import { PARNASSUM_GROUND, Parnassum } from "../brand/Parnassum.tsx";
import { VersionLabel } from "../layout/VersionLabel.tsx";

export function AuthLayout({
  title,
  children,
  footer,
  catalogueLink = true,
}: {
  /** The card's heading, also the page title. */
  title: string;
  children: ReactNode;
  /** A note under the card. */
  footer?: ReactNode;
  /** False where the person can go nowhere else yet (D-259). */
  catalogueLink?: boolean;
}) {
  const catalogue = usePublicCatalogue();

  useEffect(() => {
    const before = document.title;
    document.title = `${title} · ${APP_NAME}`;
    return () => {
      document.title = before;
    };
  }, [title]);

  return (
    <main className="flex min-h-screen flex-col bg-neutral-50 md:flex-row">
      <section
        className="relative h-44 shrink-0 overflow-hidden md:h-auto md:w-[58%]"
        style={{ background: PARNASSUM_GROUND }}
      >
        <Parnassum testId="auth-art" />
        <div className="absolute inset-x-0 bottom-0 hidden bg-gradient-to-t from-black/55 to-transparent p-10 pt-28 text-white md:block">
          <p className="font-heading text-3xl font-semibold">Publish your spatial data.</p>
          <p className="mt-1 text-sm text-white/80">
            Register, style and share maps through open standards.
          </p>
        </div>
      </section>
      <section className="flex flex-1 flex-col items-center justify-center p-6">
        <div className="w-full max-w-sm">
          <div className="mb-8 flex justify-center">
            <Logo className="h-11 w-auto" />
          </div>
          <div className="rounded-lg border border-neutral-200 bg-surface p-6 shadow-sm">
            <h1 className="mb-4 text-base font-semibold text-neutral-900">{title}</h1>
            {children}
          </div>
          {footer}
          {catalogue && catalogueLink && (
            // A full page load: /explore is the viewer page, outside this app (D-122).
            <div className="mt-6 text-center">
              <a
                href="/explore"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-link hover:underline"
              >
                Browse the public catalogue
                <LuArrowRight className="size-4" aria-hidden />
              </a>
              {catalogue.title && (
                <p className="mt-0.5 text-xs text-neutral-500">{catalogue.title}</p>
              )}
            </div>
          )}
          <VersionLabel className="mt-6 text-center text-xs text-neutral-500" />
        </div>
      </section>
    </main>
  );
}
