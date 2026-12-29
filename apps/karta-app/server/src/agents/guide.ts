/**
 * The guide for AI agents (D-244), from the `guide` folder beside this package. The website
 * shows the same file, with its front matter; whoever asks this server gets the title as a
 * heading instead. Read once.
 */
import { readFileSync } from "node:fs";

const FILE = new URL("../../guide/agent-guide.md", import.meta.url);

let guide: string | undefined;

/** The guide as Markdown: the same text for every server and every caller. */
export function agentGuide(): string {
  guide ??= withTitle(readFileSync(FILE, "utf8"));
  return guide;
}

function withTitle(page: string): string {
  const [, head = "", text = ""] = /^---\n(.*?)\n---\n+(.*)$/s.exec(page) ?? [];
  const title = /^title: (.+)$/m.exec(head)?.[1];
  if (!title) throw new Error("The guide for agents has no title.");
  return `# ${title}\n\n${text}`;
}
