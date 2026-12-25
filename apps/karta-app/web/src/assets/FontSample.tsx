/**
 * A line of text as a map's labels would show it in a font (D-198): from the font's glyph
 * files, in the text colour. It says what the font can't draw.
 */
import { useMemo } from "react";
import useSWR from "swr";
import { drawSample, type SamplePart, sampleParts } from "./glyphs.ts";

const SIZE = 28;

export function FontSample({ font, text }: { font: string; text: string }) {
  const { data: parts, error } = useSWR<SamplePart[], Error>(
    ["font-sample", font, text],
    () => sampleParts(font, text),
    { keepPreviousData: true, revalidateOnFocus: false },
  );
  const picture = useMemo(() => (parts ? drawSample(parts, SIZE) : null), [parts]);
  const missing = [
    ...new Set(parts?.filter((part) => part.kind === "missing").map((part) => part.text)),
  ].join(" ");

  if (error) return <p className="text-xs text-neutral-500">The sample could not be loaded.</p>;
  return (
    <div className="min-w-0">
      <div className="overflow-hidden" style={{ height: SIZE * 1.6 }}>
        {picture && (
          <div
            role="img"
            aria-label={`“${text}” in ${font}`}
            className="max-w-full bg-neutral-900"
            style={{
              width: picture.width,
              height: picture.height,
              mask: `url("${picture.url}") left center / contain no-repeat`,
            }}
          />
        )}
      </div>
      {missing && (
        <p className="text-xs text-amber-800">
          Not in this font, so labels leave it out: {missing}
        </p>
      )}
    </div>
  );
}
