/**
 * The admin panel's small UI kit, on Base UI (@base-ui/react, base-ui.com) and
 * Tailwind. Brand neutrals with one primary colour (primary-600; the scales are
 * in brand/theme.css). Screens build from these instead of styling raw
 * elements, so the panel stays consistent. Where Base UI has a component, the
 * kit uses it (D-140); the form controls are in controls.tsx.
 */
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Button as BaseButton } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { Field } from "@base-ui/react/field";
import { Input as BaseInput } from "@base-ui/react/input";
import { Progress } from "@base-ui/react/progress";
import type { ComponentProps, ReactNode, TextareaHTMLAttributes } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { LuCheck, LuCopy, LuLoaderCircle } from "react-icons/lu";
import { Link } from "wouter";
import { CONTROL } from "./controls.tsx";

export * from "./controls.tsx";
export * from "./DataTable.tsx";
export * from "./skeleton.tsx";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";
const BUTTON: Record<ButtonVariant, string> = {
  primary: "bg-primary-600 text-on-primary hover:bg-primary-700 disabled:bg-primary-300",
  secondary:
    "border border-neutral-300 bg-surface text-neutral-800 hover:bg-neutral-50 disabled:text-neutral-400",
  danger: "bg-danger text-white hover:bg-danger-strong disabled:bg-red-300",
  ghost: "text-neutral-700 hover:bg-neutral-100 disabled:text-neutral-400",
};

export function Button({
  variant = "secondary",
  busy = false,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: Omit<ComponentProps<typeof BaseButton>, "className"> & {
  variant?: ButtonVariant;
  busy?: boolean;
  className?: string;
}) {
  return (
    <BaseButton
      type={type}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cx(
        "inline-flex items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600",
        "disabled:cursor-not-allowed",
        BUTTON[variant],
        className,
      )}
      {...rest}
    >
      {busy && <Spinner className="size-4" />}
      {children}
    </BaseButton>
  );
}

export function Spinner({ className, label }: { className?: string; label?: string }) {
  return (
    <LuLoaderCircle
      className={cx("motion-safe:animate-spin", className ?? "size-5 text-neutral-500")}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}

interface FieldProps {
  label: string;
  description?: ReactNode;
  /** Shown under the control and marks it invalid. */
  error?: string | undefined;
  className?: string;
}

export function TextField({
  label,
  description,
  error,
  className,
  ...input
}: FieldProps & Omit<React.InputHTMLAttributes<HTMLInputElement>, "className">) {
  return (
    <Field.Root invalid={Boolean(error)} className={cx("flex flex-col gap-1", className)}>
      <Field.Label className="text-sm font-medium text-neutral-800">{label}</Field.Label>
      <Field.Control className={CONTROL} {...input} />
      {description && (
        <Field.Description className="text-xs text-neutral-500">{description}</Field.Description>
      )}
      <Field.Error match={Boolean(error)} className="text-xs text-red-600">
        {error}
      </Field.Error>
    </Field.Root>
  );
}

export function TextArea({
  label,
  description,
  error,
  className,
  ...textarea
}: FieldProps & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "className">) {
  return (
    <Field.Root invalid={Boolean(error)} className={cx("flex flex-col gap-1", className)}>
      <Field.Label className="text-sm font-medium text-neutral-800">{label}</Field.Label>
      <Field.Control render={<textarea rows={3} {...textarea} />} className={CONTROL} />
      {description && (
        <Field.Description className="text-xs text-neutral-500">{description}</Field.Description>
      )}
      <Field.Error match={Boolean(error)} className="text-xs text-red-600">
        {error}
      </Field.Error>
    </Field.Root>
  );
}

export function Alert({
  tone = "error",
  title,
  children,
}: {
  tone?: "error" | "info" | "success" | "warning";
  title?: string;
  children?: ReactNode;
}) {
  const tones = {
    error: "border-red-200 bg-red-50 text-red-800",
    warning: "border-amber-200 bg-amber-50 text-amber-900",
    info: "border-primary-200 bg-primary-50 text-primary-900",
    success: "border-green-200 bg-green-50 text-green-900",
  };
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cx("rounded-md border p-3 text-sm", tones[tone])}
    >
      {title && <p className="font-medium">{title}</p>}
      {children && <div className={title ? "mt-1" : undefined}>{children}</div>}
    </div>
  );
}

export function Badge({
  tone = "gray",
  children,
}: {
  tone?: "gray" | "blue" | "green" | "amber" | "red";
  children: ReactNode;
}) {
  const tones = {
    gray: "bg-neutral-100 text-neutral-700",
    blue: "bg-primary-50 text-link-strong",
    green: "bg-green-50 text-green-700",
    amber: "bg-amber-50 text-amber-800",
    red: "bg-red-50 text-red-700",
  };
  return (
    <span
      className={cx(
        "inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium",
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}

/**
 * A progress bar (Base UI Progress: role="progressbar" with aria-valuenow).
 * `value` is 0 to 1, or null while the amount is unknown.
 */
export function ProgressBar({
  value,
  label,
  valueText,
  className,
}: {
  value: number | null;
  /** The accessible name, e.g. "Upload progress". */
  label: string;
  /** Shown beside the bar and read out instead of the percentage, e.g. "12 MB of 40 MB". */
  valueText?: string;
  className?: string;
}) {
  const percent = value === null ? null : Math.round(Math.min(Math.max(value, 0), 1) * 1000) / 10;
  return (
    <Progress.Root
      value={percent}
      aria-label={label}
      {...(valueText ? { getAriaValueText: () => valueText } : {})}
      className={cx("flex items-center gap-2", className)}
    >
      <Progress.Track className="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-neutral-200">
        <Progress.Indicator className="block h-full rounded-full bg-primary-600 transition-[width]" />
      </Progress.Track>
      <span className="shrink-0 text-xs text-neutral-600 tabular-nums" aria-hidden>
        {valueText ?? (percent === null ? "" : `${Math.floor(percent)} %`)}
      </span>
    </Progress.Root>
  );
}

/**
 * Tabs that are pages: each one is a link with its own URL, the current one
 * marked `aria-current="page"` (layer sections, People, Files).
 */
export function PageTabs({
  label,
  tabs,
  current,
}: {
  /** Names the tab row for screen readers, e.g. "People sections". */
  label: string;
  tabs: { value: string; label: string; href: string }[];
  current: string;
}) {
  return (
    <nav aria-label={label} className="mb-6 border-b border-neutral-200">
      <ul className="-mb-px flex gap-4">
        {tabs.map((item) => (
          <li key={item.value}>
            <Link
              href={item.href}
              aria-current={item.value === current ? "page" : undefined}
              className={cx(
                "inline-block border-b-2 px-1 pb-2 text-sm font-medium",
                "focus-visible:outline-2 focus-visible:outline-primary-600",
                item.value === current
                  ? "border-primary-600 text-link-strong"
                  : "border-transparent text-neutral-600 hover:border-neutral-300 hover:text-neutral-900",
              )}
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold text-neutral-900">{title}</h1>
        {description && <p className="mt-1 text-sm text-neutral-600">{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="rounded-lg border border-dashed border-neutral-300 p-10 text-center">
      <p className="font-medium text-neutral-900">{title}</p>
      {children && <div className="mx-auto mt-2 max-w-md text-sm text-neutral-600">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** A confirmation dialog (Base UI AlertDialog: it asks, so it is an alertdialog). `onConfirm` may be async; the button shows progress. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  tone = "primary",
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "primary" | "danger";
  busy?: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 bg-black/30" />
        <AlertDialog.Popup className="fixed top-1/2 left-1/2 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-surface p-5 shadow-xl">
          <AlertDialog.Title className="text-base font-semibold text-neutral-900">
            {title}
          </AlertDialog.Title>
          {children && (
            <AlertDialog.Description render={<div />} className="mt-2 text-sm text-neutral-600">
              {children}
            </AlertDialog.Description>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <AlertDialog.Close render={<Button variant="secondary" />}>
              {cancelLabel}
            </AlertDialog.Close>
            <Button variant={tone} busy={busy} onClick={onConfirm}>
              {confirmLabel}
            </Button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/**
 * A dialog holding a small form (Base UI Dialog), e.g. "New style" with a name.
 * Submitting (Enter or the button) calls `onSubmit`; the button shows progress.
 */
export function FormDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  submitLabel,
  busy = false,
  submitDisabled = false,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  submitLabel: string;
  busy?: boolean;
  submitDisabled?: boolean;
  onSubmit: () => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">{title}</Dialog.Title>
          {description && (
            <Dialog.Description render={<div />} className="mt-1 text-sm text-neutral-600">
              {description}
            </Dialog.Description>
          )}
          <form
            className="mt-4 space-y-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && !submitDisabled) onSubmit();
            }}
          >
            {children}
            <div className="flex justify-end gap-2">
              <Dialog.Close render={<Button variant="secondary" />}>Cancel</Dialog.Close>
              <Button type="submit" variant="primary" busy={busy} disabled={submitDisabled}>
                {submitLabel}
              </Button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const HEX = /^#[0-9a-fA-F]{6}$/;

/**
 * A colour: the browser's colour picker and the same colour as `#rrggbb` text,
 * so it can be read, typed and pasted. Both controls are labelled.
 */
export function ColorField({
  label,
  value,
  onChange,
  disabled,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const [text, setText] = useState(value);
  const [editing, setEditing] = useState(false);
  const shown = editing ? text : value;
  const invalid = editing && !HEX.test(text);
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={`${id}-text`} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={`${label} (picker)`}
          value={HEX.test(value) ? value.toLowerCase() : "#000000"}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="h-8 w-10 shrink-0 cursor-pointer rounded border border-neutral-300 bg-surface p-0.5 disabled:cursor-not-allowed"
        />
        <BaseInput
          id={`${id}-text`}
          type="text"
          inputMode="text"
          spellCheck={false}
          value={shown}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-error` : undefined}
          onFocus={() => {
            setText(value);
            setEditing(true);
          }}
          onChange={(event) => {
            const next = event.target.value.trim();
            setText(next);
            if (HEX.test(next)) onChange(next.toLowerCase());
          }}
          onBlur={() => setEditing(false)}
          className={cx(CONTROL, "font-mono", invalid && "border-red-500")}
        />
      </div>
      {invalid && (
        <p id={`${id}-error`} className="text-xs text-red-600">
          Use the form #rrggbb.
        </p>
      )}
    </div>
  );
}

/**
 * A read-only value with a Copy button, e.g. a link or a key shown once. Copy
 * uses the Clipboard API; where it is missing or refused (an insecure origin,
 * say), the text is selected instead so it can be copied by hand.
 */
export function CopyField({
  label,
  value,
  description,
  multiline = false,
  className,
}: {
  label: string;
  value: string;
  description?: ReactNode;
  /** A textarea, for snippets. */
  multiline?: boolean;
  className?: string;
}) {
  const id = useId();
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const [state, setState] = useState<"idle" | "copied" | "selected">("idle");
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new value clears the note.
  useEffect(() => setState("idle"), [value]);

  const select = () => {
    ref.current?.focus();
    ref.current?.select();
  };

  async function copy() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("No clipboard");
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      select();
      setState("selected");
    }
  }

  const controlProps = {
    id,
    ref,
    readOnly: true,
    value,
    spellCheck: false,
    onFocus: select,
    "aria-describedby": description ? `${id}-description` : undefined,
    className: cx(CONTROL, "font-mono text-xs"),
  };
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <div className={cx("flex gap-2", multiline ? "items-start" : "items-center")}>
        {multiline ? (
          <textarea rows={3} {...controlProps} />
        ) : (
          <BaseInput type="text" {...controlProps} />
        )}
        <Button className="shrink-0" aria-label={`Copy ${label.toLowerCase()}`} onClick={copy}>
          {state === "copied" ? (
            <LuCheck className="size-4" aria-hidden />
          ) : (
            <LuCopy className="size-4" aria-hidden />
          )}
          {state === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {description && (
        <p id={`${id}-description`} className="text-xs text-neutral-500">
          {description}
        </p>
      )}
      <p role="status" className="text-xs text-neutral-600 empty:hidden">
        {state === "copied"
          ? "Copied to the clipboard."
          : state === "selected"
            ? "Selected. Press Ctrl+C (⌘C on a Mac) to copy."
            : ""}
      </p>
    </div>
  );
}
