/**
 * The Karta logo, always from the brand files (D-139): never rebuilt from text.
 * The files carry their own clear space around the mark. In the dark theme the
 * `-on-dark` files show instead (D-115); CSS picks one, so there is no flash.
 */

import logoUrl from "./karta-logo.svg";
import logoOnDarkUrl from "./karta-logo-on-dark.svg";
import markUrl from "./karta-mark.svg";
import markOnDarkUrl from "./karta-mark-on-dark.svg";
import { APP_NAME } from "./name.ts";

const cx = (...classes: (string | undefined)[]) => classes.filter(Boolean).join(" ");

function Themed({
  light,
  dark,
  alt,
  className,
}: {
  light: string;
  dark: string;
  alt: string;
  className: string;
}) {
  return (
    <>
      <img src={light} alt={alt} className={cx(className, "dark:hidden")} />
      <img src={dark} alt={alt} className={cx(className, "hidden dark:block")} />
    </>
  );
}

/** The horizontal lockup, mark and "karta". At least 24 px tall. */
export function Logo({ className }: { className?: string }) {
  return (
    <Themed
      light={logoUrl}
      dark={logoOnDarkUrl}
      alt={APP_NAME}
      className={className ?? "h-7 w-auto"}
    />
  );
}

/** The tiled k mark alone, where the name is clear from context. At least 24 px tall. */
export function LogoMark({ className, label = APP_NAME }: { className?: string; label?: string }) {
  return (
    <Themed light={markUrl} dark={markOnDarkUrl} alt={label} className={className ?? "size-7"} />
  );
}
