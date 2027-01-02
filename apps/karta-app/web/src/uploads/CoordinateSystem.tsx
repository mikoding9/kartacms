/**
 * The coordinate system of an uploaded file (D-281): how to read its coordinates, where the
 * file says nothing or the wrong thing. Nearly nobody needs it, so it is one line with
 * "Change" until asked for. Used by the upload panel, the Replace data dialog, and a load
 * that failed for want of it (LoadWithSystem).
 */
import { Button as BaseButton } from "@base-ui/react/button";
import { type RefObject, useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { ApiError } from "../api/client.ts";
import type { CoordinateSystem } from "../api/types.ts";
import { SearchField } from "../ui/SearchField.tsx";
import { useDebounced } from "../ui/useDebounced.ts";
import { isCsv } from "./uploadFile.ts";

export const CSV_HINT = "A CSV needs a lat and lon column (or x and y), or a WKT column.";
export const NOT_CHOSEN = "Choose a system from the list.";
const READS = "This doesn't convert the data, it says how to read it.";
const DEBOUNCE_MS = 250;
const LINK_BUTTON =
  "rounded py-1 text-sm text-link underline underline-offset-2 hover:text-link-strong focus-visible:outline-2 focus-visible:outline-primary-600";

interface Choice {
  /** Whether the field is shown in place of the line. */
  editing: boolean;
  system: CoordinateSystem | null;
  text: string;
  error: string | null;
}

const FILES_OWN: Choice = { editing: false, system: null, text: "", error: null };

/** The choice of a system, kept by the form that sends it. */
export function useSystemChoice() {
  const [choice, setChoice] = useState<Choice>(FILES_OWN);
  return {
    /** The chosen SRID; undefined for the file's own. */
    srid: choice.system?.srid,
    reset: () => setChoice(FILES_OWN),
    /** False, and said beside the field, when something was typed but nothing chosen. */
    check: (): boolean => {
      if (choice.system || !choice.text.trim()) return true;
      setChoice({ ...choice, error: NOT_CHOSEN });
      return false;
    },
    /** True for the server's word that there is no such system, now said beside the field. */
    refuse: (cause: unknown): boolean => {
      if (!(cause instanceof ApiError) || cause.code !== "srid_not_found") return false;
      setChoice((current) => ({ ...current, editing: true, error: cause.message }));
      return true;
    },
    field: { choice, onChange: setChoice },
  };
}

type FieldProps = ReturnType<typeof useSystemChoice>["field"];

/** Whether every word is in the name or the code, as the server searches. */
function matches({ name, code }: CoordinateSystem, query: string): boolean {
  const own = `${name} ${code}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => own.includes(word));
}

/** The search field, by name or number. */
export function SystemField({
  choice,
  onChange,
  description = READS,
  inputRef: givenRef,
}: FieldProps & {
  description?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const ownRef = useRef<HTMLInputElement>(null);
  const inputRef = givenRef ?? ownRef;
  const [open, setOpen] = useState(false);
  const { system, text, error } = choice;
  // The name of the choice is no search: with it in the box, the list starts anew.
  const query = system ? "" : text.trim();
  const q = useDebounced(query, DEBOUNCE_MS);
  const answer = useSWR<{ systems: CoordinateSystem[] }, ApiError>(
    open ? `/api/coordinate-systems?q=${encodeURIComponent(q)}` : null,
    { keepPreviousData: true, revalidateOnFocus: false, shouldRetryOnError: false },
  );
  const pending = query !== q || answer.isLoading;
  const failed = !pending && answer.error !== undefined;
  // While the answer is on its way, those of the last one that still fit stay.
  const systems = failed
    ? []
    : (answer.data?.systems ?? []).filter((item) => !pending || matches(item, query));

  useEffect(() => {
    if (error) inputRef.current?.focus();
  }, [error, inputRef]);

  const option = (item: CoordinateSystem) => ({
    ...item,
    value: item.code,
    label: item.name,
    detail: item.code,
  });
  return (
    <SearchField
      label="Coordinate system"
      description={description}
      placeholder="Name or EPSG number"
      error={error}
      value={system && option(system)}
      text={text}
      options={systems.map(option)}
      pending={pending}
      message={
        failed
          ? "The systems can't be loaded now. Try again in a moment."
          : systems.length > 0
            ? null
            : pending || !answer.data
              ? "Searching…"
              : "No system found. Try its name or EPSG number."
      }
      inputRef={inputRef}
      onText={(next) => onChange({ ...choice, system: null, text: next, error: null })}
      onChoose={({ srid, code, name }) =>
        onChange({ ...choice, system: { srid, code, name }, text: name, error: null })
      }
      onOpenChange={setOpen}
    />
  );
}

/** What is asked about a vector file before it is sent: the line, or the field after "Change". */
export function SystemOptions({ filename, choice, onChange }: FieldProps & { filename: string }) {
  const csv = isCsv(filename);
  const inputRef = useRef<HTMLInputElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  // The pressed button goes away, so the focus goes to what took its place.
  const pressed = useRef(false);
  const { editing } = choice;
  useEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    (editing ? inputRef : changeRef).current?.focus();
  }, [editing]);
  const edit = (next: boolean) => {
    pressed.current = true;
    onChange({ ...FILES_OWN, editing: next });
  };
  return (
    <div className="space-y-3">
      {csv && <p className="rounded-md bg-neutral-50 p-2 text-sm text-neutral-700">{CSV_HINT}</p>}
      {editing ? (
        <div className="space-y-1">
          <SystemField
            choice={choice}
            onChange={onChange}
            inputRef={inputRef}
            description={
              csv
                ? `Only if the file isn't in longitude and latitude. ${READS}`
                : `Only if the file names none, or a wrong one. ${READS}`
            }
          />
          <BaseButton type="button" className={LINK_BUTTON} onClick={() => edit(false)}>
            {csv ? "Use longitude and latitude" : "Use the file's own"}
          </BaseButton>
        </div>
      ) : (
        <p className="text-sm text-neutral-600">
          Coordinate system: {csv ? "longitude and latitude" : "as the file says"}{" "}
          <BaseButton
            ref={changeRef}
            type="button"
            className={`ml-1 ${LINK_BUTTON}`}
            aria-label="Change the coordinate system"
            onClick={() => edit(true)}
          >
            Change
          </BaseButton>
        </p>
      )}
    </div>
  );
}
