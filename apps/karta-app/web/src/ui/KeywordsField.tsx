/**
 * Keywords as chips (D-122): type one, then Enter or a comma adds it; × removes
 * it, and Backspace in the empty box removes the last. Leaving the box adds
 * what was typed, so Save never loses it. The server's limits hold here too:
 * at most 20 keywords of at most 50 characters, trimmed, duplicates ignored
 * without regard to case.
 */
import { Button as BaseButton } from "@base-ui/react/button";
import { Input as BaseInput } from "@base-ui/react/input";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { LuX } from "react-icons/lu";
import { Tooltip } from "./controls.tsx";

export const MAX_KEYWORDS = 20;
export const MAX_KEYWORD_LENGTH = 50;

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

/** Trimmed, empty items dropped, duplicates dropped without regard to case (first one kept). */
export function normalizeKeywords(keywords: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of keywords) {
    const keyword = raw.trim();
    const key = keyword.toLowerCase();
    if (keyword === "" || seen.has(key)) continue;
    seen.add(key);
    result.push(keyword);
  }
  return result;
}

/** Whether two keyword lists are the same, in order. */
export const sameKeywords = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((keyword, index) => keyword === b[index]);

/**
 * Adds the comma-separated keywords of `text` to `current`. Returns the new list
 * and, when something could not be added, why.
 */
export function addKeywords(
  current: readonly string[],
  text: string,
): { keywords: string[]; error: string | null } {
  const keywords = [...current];
  let error: string | null = null;
  for (const part of text.split(",")) {
    const keyword = part.trim();
    if (keyword === "") continue;
    if (keyword.length > MAX_KEYWORD_LENGTH) {
      error = `A keyword has at most ${MAX_KEYWORD_LENGTH} characters.`;
      continue;
    }
    if (keywords.some((item) => item.toLowerCase() === keyword.toLowerCase())) continue;
    if (keywords.length >= MAX_KEYWORDS) {
      error = `At most ${MAX_KEYWORDS} keywords.`;
      break;
    }
    keywords.push(keyword);
  }
  return { keywords, error };
}

export function KeywordsField({
  label = "Keywords",
  description,
  value,
  onChange,
  disabled = false,
}: {
  label?: string;
  description?: ReactNode;
  value: readonly string[];
  onChange: (keywords: string[]) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const full = value.length >= MAX_KEYWORDS;

  const commit = (input: string) => {
    const result = addKeywords(value, input);
    setError(result.error);
    if (!sameKeywords(result.keywords, value)) onChange(result.keywords);
    // Keep text that was refused, so it can be shortened.
    setText(result.error && input.trim().length > MAX_KEYWORD_LENGTH ? input.trim() : "");
  };

  const remove = (keyword: string) => {
    setError(null);
    onChange(value.filter((item) => item !== keyword));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      if (text.trim() !== "") commit(text);
    } else if (event.key === "Backspace" && text === "" && value.length > 0) {
      event.preventDefault();
      remove(value[value.length - 1] as string);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <div
        className={cx(
          "flex flex-wrap items-center gap-1.5 rounded-md border bg-surface px-2 py-1.5",
          "focus-within:border-primary-600 focus-within:outline-2 focus-within:outline-primary-600/30",
          error ? "border-red-500" : "border-neutral-300",
          disabled && "bg-neutral-50",
        )}
      >
        {value.length > 0 && (
          <ul aria-label={`${label} added`} className="contents">
            {value.map((keyword) => (
              <li
                key={keyword}
                className="inline-flex max-w-full items-center gap-1 rounded-full bg-neutral-100 py-0.5 pr-1 pl-2.5 text-xs text-neutral-800"
              >
                <span className="truncate">{keyword}</span>
                {!disabled && (
                  <Tooltip label={`Remove ${keyword}`}>
                    <BaseButton
                      type="button"
                      aria-label={`Remove ${keyword}`}
                      onClick={() => remove(keyword)}
                      className="rounded-full p-0.5 text-neutral-500 hover:bg-neutral-200 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
                    >
                      <LuX className="size-3" aria-hidden />
                    </BaseButton>
                  </Tooltip>
                )}
              </li>
            ))}
          </ul>
        )}
        {!disabled && (
          <BaseInput
            id={id}
            value={text}
            disabled={full}
            placeholder={
              full ? `${MAX_KEYWORDS} keywords` : value.length === 0 ? "Add keyword" : ""
            }
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-help`}
            onChange={(event) => {
              setError(null);
              const next = event.target.value;
              // A pasted list: add all but what follows the last comma.
              if (next.includes(",")) {
                const last = next.lastIndexOf(",");
                const result = addKeywords(value, next.slice(0, last));
                setError(result.error);
                if (!sameKeywords(result.keywords, value)) onChange(result.keywords);
                setText(next.slice(last + 1).trimStart());
              } else {
                setText(next);
              }
            }}
            onKeyDown={onKeyDown}
            onBlur={() => {
              if (text.trim() !== "") commit(text);
            }}
            className="min-w-24 flex-1 bg-transparent py-0.5 text-sm text-neutral-900 outline-none placeholder:text-neutral-400 disabled:cursor-not-allowed"
          />
        )}
        {disabled && value.length === 0 && <span className="text-sm text-neutral-400">None</span>}
      </div>
      <p id={`${id}-help`} className="text-xs text-neutral-500">
        {description ?? "Press Enter or type a comma after each keyword."}
      </p>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}
