/**
 * The Karta logo, always from the brand files (D-114): never rebuilt from text.
 * The files carry their own clear space around the mark.
 */
import logoUrl from "./karta-logo.svg";
import markUrl from "./karta-mark.svg";
import { APP_NAME } from "./name.ts";

/** The horizontal lockup, mark and "karta". At least 20 px tall. */
export function Logo({ className }: { className?: string }) {
  return <img src={logoUrl} alt={APP_NAME} className={className ?? "h-7 w-auto"} />;
}

/** The K mark alone, where the name is clear from context. At least 16 px tall. */
export function LogoMark({ className, label = APP_NAME }: { className?: string; label?: string }) {
  return <img src={markUrl} alt={label} className={className ?? "size-7"} />;
}
