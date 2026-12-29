import { useLayoutEffect, useRef } from "react";
import { type MarkdownOptions, showMarkdown } from "./markdown.ts";

/** A Markdown text, drawn (D-189). Its nodes are showMarkdown's; React only holds the place. */
export function MarkdownText({
  text,
  className,
  breaks = false,
  linksHere = false,
}: { text: string; className?: string } & MarkdownOptions) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current) return showMarkdown(ref.current, text, undefined, { breaks, linksHere });
  }, [text, breaks, linksHere]);
  return (
    <div className={className}>
      <div ref={ref} />
    </div>
  );
}
