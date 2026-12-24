import { useLayoutEffect, useRef } from "react";
import { showMarkdown } from "./markdown.ts";

/** A Markdown text, drawn (D-189). Its nodes are showMarkdown's; React only holds the place. */
export function MarkdownText({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current) return showMarkdown(ref.current, text);
  }, [text]);
  return (
    <div className={className}>
      <div ref={ref} />
    </div>
  );
}
