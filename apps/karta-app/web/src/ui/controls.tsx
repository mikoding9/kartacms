/**
 * Form controls on Base UI (D-140): where Base UI has a component, the panel uses
 * it through these wrappers instead of a native element or a hand-built one.
 * Screens never style Base UI parts directly; they pick a wrapper and a variant.
 * All colours come from the theme, so light and dark need nothing extra.
 */
import { Button as BaseButton } from "@base-ui/react/button";
import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { Collapsible as BaseCollapsible } from "@base-ui/react/collapsible";
import { Combobox } from "@base-ui/react/combobox";
import { Field } from "@base-ui/react/field";
import { Fieldset as BaseFieldset } from "@base-ui/react/fieldset";
import { Input as BaseInput } from "@base-ui/react/input";
import { NumberField as BaseNumberField } from "@base-ui/react/number-field";
import { Radio as BaseRadio } from "@base-ui/react/radio";
import { RadioGroup as BaseRadioGroup } from "@base-ui/react/radio-group";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Slider as BaseSlider } from "@base-ui/react/slider";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { Toggle as BaseToggle } from "@base-ui/react/toggle";
import { ToggleGroup as BaseToggleGroup } from "@base-ui/react/toggle-group";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { useId, useRef } from "react";
import {
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuChevronsUpDown,
  LuMinus,
  LuPlus,
  LuX,
} from "react-icons/lu";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

const FOCUS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600";

/** The text-field look, shared by inputs, select triggers and number fields. */
export const CONTROL =
  "w-full rounded-md border border-neutral-300 bg-surface px-3 py-1.5 text-sm text-neutral-900 " +
  "placeholder:text-neutral-400 focus:border-primary-600 focus:outline-2 focus:outline-primary-600/30 " +
  "data-[invalid]:border-red-500 aria-[invalid=true]:border-red-500 disabled:bg-neutral-50 " +
  "disabled:text-neutral-500";

const LABEL = "text-sm font-medium text-neutral-800";
const HELP = "text-xs text-neutral-600";

const POPUP =
  "rounded-md border border-neutral-200 bg-surface py-1 text-sm text-neutral-900 shadow-lg outline-none";
const ITEM =
  "grid cursor-default grid-cols-[1rem_1fr] items-center gap-2 py-1.5 pr-3 pl-2 outline-none " +
  "select-none data-highlighted:bg-neutral-100 data-disabled:text-neutral-400";

type AriaProps = {
  id?: string | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  "aria-describedby"?: string | undefined;
  "aria-required"?: boolean | undefined;
};

// ---------------------------------------------------------------------------
// Input

/** A bare text input (Base UI Input), for a control labelled by `aria-label` or a nearby label. */
export function Input({ className, ...props }: ComponentProps<typeof BaseInput>) {
  return <BaseInput className={cx(CONTROL, className as string | undefined)} {...props} />;
}

// ---------------------------------------------------------------------------
// Select: a list to pick one from. Longer lists become a searchable combobox.

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
  /** A small picture before the label, for choices that are about looks; decorative. */
  picture?: ReactNode | undefined;
  disabled?: boolean | undefined;
}

/** Lists longer than this are searchable (Base UI Combobox) instead of a plain Select. */
export const SEARCHABLE_AFTER = 15;

export interface SelectProps<V extends string> extends AriaProps {
  value: V;
  onValueChange: (value: V) => void;
  options: SelectOption<V>[];
  /** Shown while `value` is not one of the options. */
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  invalid?: boolean | undefined;
  /** Overrides the length rule: force a plain select (false) or a combobox (true). */
  searchable?: boolean | undefined;
  className?: string | undefined;
}

export function Select<V extends string>(props: SelectProps<V>) {
  const searchable = props.searchable ?? props.options.length > SEARCHABLE_AFTER;
  return searchable ? <SearchSelect {...props} /> : <PlainSelect {...props} />;
}

/** Base UI treats "" as no value; options whose value is "" (Any, Default) go in as this. */
const EMPTY = "\u0000empty";
const toBase = (value: string) => (value === "" ? EMPTY : value);
const fromBase = (value: string) => (value === EMPTY ? "" : value);

function PlainSelect<V extends string>({
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  invalid,
  className,
  ...aria
}: SelectProps<V>) {
  const known = options.some((option) => option.value === value);
  const items = options.map((option) => ({ ...option, value: toBase(option.value) }));
  return (
    <BaseSelect.Root
      items={items}
      value={known ? toBase(value) : null}
      onValueChange={(next) => {
        if (next !== null) onValueChange(fromBase(next) as V);
      }}
      disabled={disabled}
    >
      <BaseSelect.Trigger
        {...aria}
        aria-invalid={invalid || undefined}
        className={cx(
          CONTROL,
          "flex items-center justify-between gap-2 text-left data-disabled:bg-neutral-50 data-disabled:text-neutral-500",
          disabled ? "cursor-not-allowed" : "cursor-pointer",
          className,
        )}
      >
        <BaseSelect.Value
          placeholder={placeholder ?? ""}
          className="min-w-0 truncate data-placeholder:text-neutral-400"
        />
        <BaseSelect.Icon className="shrink-0 text-neutral-500">
          <LuChevronsUpDown className="size-4" aria-hidden />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner
          className="z-50 outline-none"
          sideOffset={4}
          alignItemWithTrigger={false}
        >
          <BaseSelect.Popup
            className={cx(
              POPUP,
              "min-w-[var(--anchor-width)] max-w-[var(--available-width)] wrap-anywhere",
            )}
          >
            <BaseSelect.List className="max-h-[min(20rem,var(--available-height))] overflow-y-auto">
              {items.map((option) => (
                <BaseSelect.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className={ITEM}
                >
                  <BaseSelect.ItemIndicator className="col-start-1 text-link">
                    <LuCheck className="size-4" aria-hidden />
                  </BaseSelect.ItemIndicator>
                  <span className="col-start-2 flex items-center gap-2">
                    {option.picture}
                    <BaseSelect.ItemText>{option.label}</BaseSelect.ItemText>
                  </span>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}

function SearchSelect<V extends string>({
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  invalid,
  className,
  ...aria
}: SelectProps<V>) {
  const selected = options.find((option) => option.value === value) ?? null;
  const open = useRef(false);
  return (
    <Combobox.Root
      items={options}
      value={selected}
      onValueChange={(next: SelectOption<V> | null) => {
        if (next) onValueChange(next.value);
      }}
      itemToStringLabel={(option: SelectOption<V>) => option.label}
      isItemEqualToValue={(a: SelectOption<V>, b: SelectOption<V>) => a.value === b.value}
      disabled={disabled}
      onOpenChange={(next) => {
        open.current = next;
      }}
    >
      <Combobox.InputGroup className={cx("relative", className)}>
        <Combobox.Input
          {...aria}
          aria-invalid={invalid || undefined}
          placeholder={placeholder ?? "Search…"}
          className={cx(CONTROL, "pr-8")}
          // The name of the choice is there to be typed over, not added to. The press that
          // brings the focus would put a caret in it after the focus, and WebKit after the
          // click too: it only focuses. A press in the focused box places the caret.
          onFocus={(event) => event.currentTarget.select()}
          onMouseDown={(event) => {
            if (event.button !== 0 || document.activeElement === event.currentTarget) return;
            event.preventDefault();
            event.currentTarget.focus();
          }}
          // Base UI empties a closed list at Escape. This one always has a choice, so the
          // box would stay empty beside a value that is still set.
          onKeyDown={(event) => {
            if (event.key === "Escape" && !open.current) event.preventBaseUIHandler();
          }}
        />
        <Combobox.Trigger
          aria-label="Show all"
          className="absolute inset-y-0 right-0 flex w-8 items-center justify-center text-neutral-500"
        >
          <LuChevronDown className="size-4" aria-hidden />
        </Combobox.Trigger>
      </Combobox.InputGroup>
      <Combobox.Portal>
        <Combobox.Positioner className="z-50 outline-none" sideOffset={4}>
          <Combobox.Popup
            className={cx(POPUP, "w-[var(--anchor-width)] max-w-[var(--available-width)]")}
          >
            <Combobox.Empty className="px-3 py-2 text-neutral-500 empty:hidden">
              No matches.
            </Combobox.Empty>
            <Combobox.List className="max-h-[min(20rem,var(--available-height))] overflow-y-auto data-empty:p-0">
              {(option: SelectOption<V>) => (
                <Combobox.Item
                  key={option.value}
                  value={option}
                  disabled={option.disabled}
                  className={ITEM}
                >
                  <Combobox.ItemIndicator className="col-start-1 text-link">
                    <LuCheck className="size-4" aria-hidden />
                  </Combobox.ItemIndicator>
                  <span className="col-start-2 flex items-center gap-2">
                    {option.picture}
                    {option.label}
                  </span>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

/** A labelled Select, with an optional description and error. */
export function SelectField<V extends string>({
  label,
  description,
  error,
  className,
  ...select
}: Omit<
  SelectProps<V>,
  "id" | "aria-label" | "aria-labelledby" | "aria-describedby" | "invalid"
> & {
  label: string;
  description?: ReactNode | undefined;
  error?: string | undefined;
}) {
  const id = useId();
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      <Select
        {...select}
        id={id}
        invalid={Boolean(error)}
        aria-describedby={description ? `${id}-description` : undefined}
      />
      {description && (
        <p id={`${id}-description`} className="text-xs text-neutral-500">
          {description}
        </p>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// MultiSelectField: pick several from a searchable list, shown as chips.

/** A labelled, searchable picker of several options (Base UI Combobox with chips). */
export function MultiSelectField<V extends string>({
  label,
  description,
  error,
  value,
  onValueChange,
  options,
  placeholder,
  max,
  disabled,
  className,
}: {
  label: string;
  description?: ReactNode | undefined;
  error?: string | undefined;
  value: readonly V[];
  onValueChange: (value: V[]) => void;
  options: SelectOption<V>[];
  placeholder?: string | undefined;
  /** At this many, the rest can no longer be picked. */
  max?: number | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}) {
  const id = useId();
  const chosen = value.flatMap((item) => options.find((option) => option.value === item) ?? []);
  const full = max !== undefined && value.length >= max;
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      <Combobox.Root
        multiple
        items={options}
        value={chosen}
        onValueChange={(next: SelectOption<V>[]) => {
          if (max !== undefined && next.length > max && next.length > value.length) return;
          onValueChange(next.map((option) => option.value));
        }}
        itemToStringLabel={(option: SelectOption<V>) => option.label}
        isItemEqualToValue={(a: SelectOption<V>, b: SelectOption<V>) => a.value === b.value}
        disabled={disabled}
      >
        <Combobox.InputGroup
          className={cx(
            "relative rounded-md border bg-surface py-1 pr-8 pl-1.5",
            "focus-within:border-primary-600 focus-within:outline-2 focus-within:outline-primary-600/30",
            error ? "border-red-500" : "border-neutral-300",
            disabled && "bg-neutral-50",
          )}
        >
          <Combobox.Chips className="flex flex-wrap items-center gap-1.5">
            {chosen.map((option) => (
              <Combobox.Chip
                key={option.value}
                aria-label={option.label}
                className="inline-flex max-w-full items-center gap-1 rounded bg-neutral-100 py-0.5 pr-1 pl-2 text-xs text-neutral-800 outline-none data-highlighted:bg-primary-100 focus-within:bg-primary-100"
              >
                <span className="truncate">{option.label}</span>
                <Combobox.ChipRemove
                  aria-label={`Remove ${option.label}`}
                  className="rounded p-0.5 text-neutral-500 hover:bg-neutral-200 hover:text-neutral-900"
                >
                  <LuX className="size-3" aria-hidden />
                </Combobox.ChipRemove>
              </Combobox.Chip>
            ))}
            <Combobox.Input
              id={id}
              aria-invalid={error ? true : undefined}
              aria-describedby={description ? `${id}-description` : undefined}
              placeholder={chosen.length === 0 ? (placeholder ?? "Search…") : ""}
              className="min-w-24 flex-1 bg-transparent px-1 py-0.5 text-sm text-neutral-900 outline-none placeholder:text-neutral-400"
            />
          </Combobox.Chips>
          <Combobox.Trigger
            aria-label="Show all"
            className="absolute inset-y-0 right-0 flex w-8 items-center justify-center text-neutral-500"
          >
            <LuChevronDown className="size-4" aria-hidden />
          </Combobox.Trigger>
        </Combobox.InputGroup>
        <Combobox.Portal>
          <Combobox.Positioner className="z-50 outline-none" sideOffset={4}>
            <Combobox.Popup
              className={cx(POPUP, "w-[var(--anchor-width)] max-w-[var(--available-width)]")}
            >
              <Combobox.Empty className="px-3 py-2 text-neutral-500 empty:hidden">
                No matches.
              </Combobox.Empty>
              <Combobox.List className="max-h-[min(16rem,var(--available-height))] overflow-y-auto data-empty:p-0">
                {(option: SelectOption<V>) => (
                  <Combobox.Item
                    key={option.value}
                    value={option}
                    disabled={option.disabled || (full && !value.includes(option.value))}
                    className={ITEM}
                  >
                    <Combobox.ItemIndicator className="col-start-1 text-link">
                      <LuCheck className="size-4" aria-hidden />
                    </Combobox.ItemIndicator>
                    <span className="col-start-2">{option.label}</span>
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
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Checkbox, Switch

const BOX =
  "flex size-4 shrink-0 items-center justify-center rounded border border-neutral-400 bg-surface " +
  "text-on-primary data-checked:border-primary-600 data-checked:bg-primary-600 " +
  "data-indeterminate:border-primary-600 data-indeterminate:bg-primary-600 " +
  "data-disabled:cursor-not-allowed data-disabled:opacity-50 " +
  FOCUS;

export interface CheckboxProps extends AriaProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Text beside the box; the whole row is clickable. Leave out for a bare box with `aria-label`. */
  label?: ReactNode | undefined;
  /** A line under the label, read with it. */
  description?: ReactNode | undefined;
  disabled?: boolean | undefined;
  indeterminate?: boolean | undefined;
  className?: string | undefined;
}

export function Checkbox({
  checked,
  onCheckedChange,
  label,
  description,
  disabled,
  indeterminate,
  className,
  ...aria
}: CheckboxProps) {
  const descriptionId = useId();
  const labelId = useId();
  const box = (
    <BaseCheckbox.Root
      aria-labelledby={label !== undefined && !aria["aria-label"] ? labelId : undefined}
      {...aria}
      aria-describedby={
        cx(aria["aria-describedby"], description ? descriptionId : undefined) || undefined
      }
      checked={checked}
      indeterminate={indeterminate}
      disabled={disabled}
      onCheckedChange={(next) => onCheckedChange(next)}
      className={cx(BOX, label === undefined && className, label !== undefined && "mt-0.5")}
    >
      <BaseCheckbox.Indicator className="flex data-unchecked:hidden">
        {indeterminate ? (
          <LuMinus className="size-3" strokeWidth={3} aria-hidden />
        ) : (
          <LuCheck className="size-3" strokeWidth={3} aria-hidden />
        )}
      </BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
  if (label === undefined) return box;
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: Base UI's checkbox is the control inside.
    <label
      className={cx(
        "flex items-start gap-2 text-sm text-neutral-800",
        disabled ? "cursor-not-allowed text-neutral-500" : "cursor-pointer",
        className,
      )}
    >
      {box}
      <span className="min-w-0">
        <span id={labelId}>{label}</span>
        {description && (
          <span id={descriptionId} className={cx("block", HELP)}>
            {description}
          </span>
        )}
      </span>
    </label>
  );
}

export interface SwitchProps extends AriaProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label?: ReactNode | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}

export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled,
  className,
  ...aria
}: SwitchProps) {
  const control = (
    <BaseSwitch.Root
      {...aria}
      checked={checked}
      disabled={disabled}
      onCheckedChange={(next) => onCheckedChange(next)}
      className={cx(
        "relative inline-flex h-5 w-9 shrink-0 rounded-full bg-neutral-300 transition-colors",
        "data-checked:bg-primary-600 data-disabled:cursor-not-allowed data-disabled:opacity-50",
        FOCUS,
      )}
    >
      <BaseSwitch.Thumb className="absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow transition-transform data-checked:translate-x-4" />
    </BaseSwitch.Root>
  );
  if (label === undefined) return control;
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: Base UI's switch is the control inside.
    <label
      className={cx(
        "inline-flex items-center gap-2 text-sm font-medium text-neutral-900",
        disabled ? "cursor-not-allowed" : "cursor-pointer",
        className,
      )}
    >
      {control}
      {label}
    </label>
  );
}

// ---------------------------------------------------------------------------
// Radio

export function RadioGroup<V extends string>({
  value,
  onValueChange,
  disabled,
  className,
  children,
  ...aria
}: AriaProps & {
  value: V;
  onValueChange: (value: V) => void;
  disabled?: boolean | undefined;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <BaseRadioGroup
      {...aria}
      value={value}
      disabled={disabled}
      onValueChange={(next) => onValueChange(next as V)}
      className={className}
    >
      {children}
    </BaseRadioGroup>
  );
}

const DOT =
  "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-neutral-400 " +
  "bg-surface data-checked:border-primary-600 data-disabled:opacity-50 " +
  FOCUS;

/**
 * One choice in a RadioGroup. `plain`: a dot and a label. `card`: a bordered box
 * that highlights when chosen, for choices with a line of help. `segment`: one
 * button of a segmented control (put them in a `SEGMENTS` row).
 */
export function Radio({
  value,
  label,
  description,
  icon,
  disabled,
  variant = "plain",
  className,
}: {
  value: string;
  label: ReactNode;
  description?: ReactNode | undefined;
  icon?: ReactNode | undefined;
  disabled?: boolean | undefined;
  variant?: "plain" | "card" | "segment" | undefined;
  className?: string | undefined;
}) {
  const descriptionId = useId();
  const labelId = useId();
  if (variant === "segment") {
    return (
      <BaseRadio.Root
        value={value}
        disabled={disabled}
        className={cx(
          "flex items-center gap-1.5 rounded px-3 py-1 text-sm font-medium text-neutral-700",
          "hover:bg-neutral-100 data-checked:bg-primary-600 data-checked:text-on-primary",
          "data-disabled:cursor-not-allowed data-disabled:opacity-50",
          FOCUS,
          className,
        )}
      >
        {icon}
        {label}
      </BaseRadio.Root>
    );
  }
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: Base UI's radio is the control inside.
    <label
      className={cx(
        "flex items-start gap-2 text-sm",
        variant === "card" &&
          "gap-3 rounded-md border border-neutral-200 p-3 has-[[data-checked]]:border-primary-600 has-[[data-checked]]:bg-primary-50/50",
        disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
        className,
      )}
    >
      <BaseRadio.Root
        value={value}
        disabled={disabled}
        aria-labelledby={labelId}
        aria-describedby={description ? descriptionId : undefined}
        className={DOT}
      >
        <BaseRadio.Indicator className="size-2 rounded-full bg-primary-600 data-unchecked:hidden" />
      </BaseRadio.Root>
      <span className="min-w-0">
        <span
          id={labelId}
          className={cx(
            "block",
            variant === "card" ? "font-medium text-neutral-900" : "text-neutral-800",
          )}
        >
          {label}
        </span>
        {description && (
          <span id={descriptionId} className={cx("block", HELP)}>
            {description}
          </span>
        )}
      </span>
    </label>
  );
}

/** The row around `segment` radios or toggles. */
export const SEGMENTS = "inline-flex gap-0.5 rounded-md border border-neutral-200 bg-surface p-0.5";

// ---------------------------------------------------------------------------
// Toggle, ToggleGroup: buttons that stay pressed (map tools, view options).

export function ToggleGroup({
  value,
  onValueChange,
  multiple = false,
  className,
  children,
  ...aria
}: AriaProps & {
  value: string[];
  onValueChange: (value: string[]) => void;
  multiple?: boolean | undefined;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <BaseToggleGroup
      {...aria}
      value={value}
      multiple={multiple}
      onValueChange={(next) => onValueChange(next)}
      className={className ?? SEGMENTS}
    >
      {children}
    </BaseToggleGroup>
  );
}

export const TOGGLE =
  "flex items-center gap-1.5 rounded px-2 py-1 text-sm font-medium text-neutral-700 " +
  "hover:bg-neutral-100 data-pressed:bg-primary-600 data-pressed:text-on-primary " +
  "data-disabled:cursor-not-allowed data-disabled:opacity-50 " +
  FOCUS;

/** A pressable button; inside a ToggleGroup give it a `value`, alone use `pressed`. */
export function Toggle({ className, ...props }: ComponentProps<typeof BaseToggle>) {
  return <BaseToggle className={cx(TOGGLE, className as string | undefined)} {...props} />;
}

// ---------------------------------------------------------------------------
// Slider, NumberField

export function Slider({
  value,
  onValueChange,
  min = 0,
  max = 100,
  step = 1,
  disabled,
  valueText,
  className,
  ...aria
}: AriaProps & {
  value: number;
  onValueChange: (value: number) => void;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  disabled?: boolean | undefined;
  /** What a screen reader says for a value, e.g. "60 %"; the bare number otherwise. */
  valueText?: ((value: number) => string) | undefined;
  className?: string | undefined;
}) {
  return (
    <BaseSlider.Root
      value={value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onValueChange={(next) => onValueChange(Array.isArray(next) ? (next[0] ?? min) : next)}
      className={cx("w-full", className)}
    >
      {/* Half a thumb of room at each end, which the track's two caps fill, keeps the thumb inside. */}
      <BaseSlider.Control className="isolate flex h-5 w-full touch-none items-center px-2 select-none data-disabled:opacity-50">
        <BaseSlider.Track
          className={cx(
            "h-1 w-full bg-neutral-200",
            "before:absolute before:inset-y-0 before:-left-2 before:w-2 before:rounded-l-full before:bg-primary-600",
            "after:absolute after:inset-y-0 after:-right-2 after:-z-10 after:w-2 after:rounded-r-full after:bg-neutral-200",
          )}
        >
          <BaseSlider.Indicator className="bg-primary-600" />
          <BaseSlider.Thumb
            {...aria}
            getAriaValueText={valueText ? (_formatted, raw) => valueText(raw) : undefined}
            className={cx(
              "size-4 rounded-full border-2 border-primary-600 bg-surface shadow",
              "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primary-600",
            )}
          />
        </BaseSlider.Track>
      </BaseSlider.Control>
    </BaseSlider.Root>
  );
}

export interface NumberFieldProps extends AriaProps {
  value: number | null;
  onValueChange: (value: number | null) => void;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  disabled?: boolean | undefined;
  required?: boolean | undefined;
  placeholder?: string | undefined;
  invalid?: boolean | undefined;
  /** Thousands separators: off by default (zoom levels, codes, ports). */
  grouping?: boolean | undefined;
  className?: string | undefined;
}

/** A number with − and + steppers (Base UI NumberField). Arrow keys step too. */
export function NumberField({
  value,
  onValueChange,
  min,
  max,
  step = 1,
  disabled,
  required,
  placeholder,
  invalid,
  grouping = false,
  className,
  id,
  ...aria
}: NumberFieldProps) {
  const stepper =
    "flex w-7 shrink-0 items-center justify-center text-neutral-500 hover:bg-neutral-100 " +
    "data-disabled:cursor-not-allowed data-disabled:opacity-40";
  return (
    <BaseNumberField.Root
      // On the root, which gives it to the input and names it in the steppers' aria-controls.
      id={id}
      value={value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      required={required}
      format={{ useGrouping: grouping, maximumFractionDigits: 20 }}
      onValueChange={(next) => onValueChange(next)}
      className={className}
    >
      <BaseNumberField.Group
        className={cx(
          "flex w-full overflow-hidden rounded-md border border-neutral-300 bg-surface",
          "focus-within:border-primary-600 focus-within:outline-2 focus-within:outline-primary-600/30",
          invalid && "border-red-500",
          disabled && "bg-neutral-50",
        )}
      >
        <BaseNumberField.Decrement
          aria-label="Decrease"
          className={cx(stepper, "border-r border-neutral-200")}
        >
          <LuMinus className="size-3.5" aria-hidden />
        </BaseNumberField.Decrement>
        <BaseNumberField.Input
          {...aria}
          aria-invalid={invalid || undefined}
          placeholder={placeholder}
          className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-center text-sm text-neutral-900 tabular-nums outline-none placeholder:text-neutral-400 disabled:text-neutral-500"
        />
        <BaseNumberField.Increment
          aria-label="Increase"
          className={cx(stepper, "border-l border-neutral-200")}
        >
          <LuPlus className="size-3.5" aria-hidden />
        </BaseNumberField.Increment>
      </BaseNumberField.Group>
    </BaseNumberField.Root>
  );
}

// ---------------------------------------------------------------------------
// Fieldset, Collapsible, Tooltip

/** A group of controls with a legend (Base UI Fieldset). */
export function Fieldset({
  legend,
  legendClassName,
  className,
  children,
  ...rest
}: Omit<ComponentProps<typeof BaseFieldset.Root>, "className"> & {
  legend?: ReactNode | undefined;
  legendClassName?: string | undefined;
  className?: string | undefined;
}) {
  return (
    <BaseFieldset.Root className={className} {...rest}>
      {legend !== undefined && (
        <BaseFieldset.Legend className={legendClassName ?? LABEL}>{legend}</BaseFieldset.Legend>
      )}
      {children}
    </BaseFieldset.Root>
  );
}

/** A section that opens and closes (Base UI Collapsible), in place of `<details>`. */
export function Collapsible({
  summary,
  defaultOpen = false,
  className,
  triggerClassName,
  children,
}: {
  summary: ReactNode;
  defaultOpen?: boolean | undefined;
  className?: string | undefined;
  triggerClassName?: string | undefined;
  children: ReactNode;
}) {
  return (
    <BaseCollapsible.Root defaultOpen={defaultOpen} className={className}>
      <BaseCollapsible.Trigger
        className={cx(
          "group inline-flex items-center gap-1 rounded text-left font-medium text-neutral-700 hover:text-neutral-900",
          FOCUS,
          triggerClassName,
        )}
      >
        <LuChevronRight
          className="size-4 shrink-0 transition-transform group-data-[panel-open]:rotate-90"
          aria-hidden
        />
        {summary}
      </BaseCollapsible.Trigger>
      <BaseCollapsible.Panel className="mt-2">{children}</BaseCollapsible.Panel>
    </BaseCollapsible.Root>
  );
}

/**
 * A tooltip on a control whose label is not visible, typically an icon button
 * (Base UI Tooltip). The control keeps its own `aria-label`; the tooltip shows
 * it to sighted pointer and keyboard users.
 */
export function Tooltip({
  label,
  side = "top",
  disabled = false,
  children,
}: {
  label: ReactNode;
  side?: "top" | "bottom" | "left" | "right" | undefined;
  disabled?: boolean | undefined;
  children: ReactElement;
}) {
  if (disabled) return children;
  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} sideOffset={6} className="z-50">
          <BaseTooltip.Popup className="max-w-xs rounded-md bg-neutral-900 px-2 py-1 text-xs font-medium text-neutral-50 shadow-md">
            {label}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}

/**
 * A button showing only an icon: its label is the `aria-label` and a tooltip
 * (Base UI Button and Tooltip).
 */
export function IconButton({
  label,
  tooltip,
  tooltipSide = "top",
  className,
  children,
  type = "button",
  ...rest
}: Omit<ComponentProps<typeof BaseButton>, "className" | "aria-label"> & {
  label: string;
  /**
   * What the tooltip says where the label is not enough, such as why the button
   * is disabled; give such a button `focusableWhenDisabled`, so that it is shown.
   */
  tooltip?: ReactNode | undefined;
  tooltipSide?: "top" | "bottom" | "left" | "right" | undefined;
  className?: string | undefined;
}) {
  return (
    <Tooltip label={tooltip ?? label} side={tooltipSide}>
      <BaseButton
        type={type}
        aria-label={label}
        className={cx(
          "inline-flex shrink-0 items-center justify-center rounded-md p-1.5 text-neutral-600",
          "hover:bg-neutral-100 hover:text-neutral-900 disabled:cursor-not-allowed disabled:opacity-50",
          "data-disabled:cursor-not-allowed data-disabled:opacity-50",
          FOCUS,
          className,
        )}
        {...rest}
      >
        {children}
      </BaseButton>
    </Tooltip>
  );
}

/**
 * Field parts, for a labelled control the wrappers above don't cover, and
 * Collapsible parts, for a section whose trigger is one of a row's icon buttons.
 */
export { BaseCollapsible as CollapsibleParts, Field };
