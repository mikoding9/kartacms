/**
 * A labelled field that searches a long list on the server and takes one result (Base UI
 * Combobox). The caller asks the server and says what to show; this is the look and the
 * keyboard. In its own module, so that only the pages that use it load it.
 */
import { Combobox } from "@base-ui/react/combobox";
import { type ReactNode, type Ref, useId, useRef } from "react";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

export interface SearchOption {
  value: string;
  label: string;
  /** Said after the label, muted, such as a code. */
  detail: string;
}

export function SearchField<O extends SearchOption>({
  label,
  description,
  error,
  placeholder,
  value,
  text,
  options,
  pending,
  message,
  inputRef,
  onText,
  onChoose,
  onOpenChange,
}: {
  label: string;
  description?: ReactNode;
  error?: string | null;
  placeholder?: string;
  value: O | null;
  /** What is in the box: the choice's label, or what is being typed. */
  text: string;
  options: O[];
  /** The options aren't yet those of the text: Enter takes none of them. */
  pending: boolean;
  /** Said in the list in place of options: that it searches, or found nothing. */
  message: string | null;
  inputRef?: Ref<HTMLInputElement>;
  onText: (text: string) => void;
  onChoose: (option: O) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const id = useId();
  const open = useRef(false);
  const describedBy = [
    value && `${id}-detail`,
    description && `${id}-description`,
    error && `${id}-error`,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <Combobox.Root
        items={options}
        // The server has searched.
        filter={null}
        autoHighlight
        value={value}
        onValueChange={(next: O | null) => {
          if (next) onChoose(next);
        }}
        inputValue={text}
        // Only what is typed: Base UI also empties the box when the list closes without a
        // choice, and a system that was typed but not chosen would go unnoticed.
        onInputValueChange={(next, details) => {
          if (details.reason === "input-change") onText(next);
        }}
        itemToStringLabel={(option: O) => option.label}
        isItemEqualToValue={(a: O, b: O) => a.value === b.value}
        onOpenChange={(next) => {
          open.current = next;
          onOpenChange(next);
        }}
      >
        <Combobox.InputGroup
          className={cx(
            "flex items-center gap-2 rounded-md border bg-surface pr-3",
            "focus-within:border-primary-600 focus-within:outline-2 focus-within:outline-primary-600/30",
            error ? "border-red-500" : "border-neutral-300",
          )}
        >
          <Combobox.Input
            ref={inputRef}
            id={id}
            aria-describedby={describedBy || undefined}
            aria-invalid={error ? true : undefined}
            placeholder={placeholder}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent py-1.5 pl-3 text-sm text-ellipsis text-neutral-900 outline-none placeholder:text-neutral-400"
            // The name of the choice is there to be typed over, not added to. As in the
            // searchable Select, the press that brings the focus must not put a caret in it.
            onFocus={(event) => event.currentTarget.select()}
            onMouseDown={(event) => {
              if (event.button !== 0 || document.activeElement === event.currentTarget) return;
              event.preventDefault();
              event.currentTarget.focus();
            }}
            onKeyDown={(event) => {
              // Base UI empties a closed field at Escape; here it closes the dialog around it.
              if (event.key === "Escape" && !open.current) event.preventBaseUIHandler();
              if (event.key !== "Enter") return;
              // Enter chooses; it doesn't send the form while nothing is chosen.
              if (!value || open.current) event.preventDefault();
              if (pending || options.length === 0) event.preventBaseUIHandler();
            }}
          />
          {value && (
            <span id={`${id}-detail`} className="shrink-0 text-xs text-neutral-500">
              {value.detail}
            </span>
          )}
        </Combobox.InputGroup>
        <Combobox.Portal>
          <Combobox.Positioner className="z-50 outline-none" sideOffset={4}>
            <Combobox.Popup className="w-[var(--anchor-width)] max-w-[var(--available-width)] rounded-md border border-neutral-200 bg-surface py-1 text-sm text-neutral-900 shadow-lg outline-none">
              <Combobox.Status className="px-3 py-2 text-neutral-500 empty:p-0">
                {message}
              </Combobox.Status>
              <Combobox.List className="max-h-[min(16rem,var(--available-height))] overflow-y-auto">
                {(option: O) => (
                  <Combobox.Item
                    key={option.value}
                    value={option}
                    className="flex cursor-default flex-wrap items-baseline gap-x-2 px-3 py-1.5 outline-none select-none data-highlighted:bg-neutral-100"
                  >
                    <span className="min-w-0 break-words">{option.label}</span>{" "}
                    <span className="text-xs text-neutral-500">{option.detail}</span>
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
      {description && (
        <p id={`${id}-description`} className="text-xs text-neutral-500">
          {description}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
