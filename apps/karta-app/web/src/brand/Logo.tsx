/**
 * The Karta logo, always from the brand files (D-114): never rebuilt from text.
 * The files carry their own clear space around the mark.
 */
import markUrl from "./karta-mark.svg";
import productLogoUrl from "./kartacms-logo.svg";

/** The product-name lockup ("kartacms"). At least 24 px tall. */
export function ProductLogo({ className }: { className?: string }) {
  return <img src={productLogoUrl} alt="kartaCMS" className={className ?? "h-7 w-auto"} />;
}

/** The K mark alone, where the name is clear from context. At least 16 px tall. */
export function LogoMark({
  className,
  label = "kartaCMS",
}: {
  className?: string;
  label?: string;
}) {
  return <img src={markUrl} alt={label} className={className ?? "size-7"} />;
}
