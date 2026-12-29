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
import { Menu } from "@base-ui/react/menu";
import { Progress } from "@base-ui/react/progress";
import type { ComponentProps, ReactNode, TextareaHTMLAttributes } from "react";
import { useEffect, useId, useRef, useState } from "react";
import {
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuCopy,
  LuEllipsis,
  LuLoaderCircle,
} from "react-icons/lu";
import { Link } from "wouter";
import { CONTROL } from "./controls.tsx";

export * from "./controls.tsx";
export * from "./DataTable.tsx";
export * from "./skeleton.tsx";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";
// Base UI's `data-disabled`: a button that keeps the focus while it is off isn't `:disabled`.
const BUTTON: Record<ButtonVariant, string> = {
  primary:
    "bg-primary-600 text-on-primary not-data-disabled:hover:bg-primary-700 data-disabled:bg-primary-300",
  secondary:
    "border border-neutral-300 bg-surface text-neutral-800 not-data-disabled:hover:bg-neutral-50 data-disabled:text-neutral-400",
  danger: "bg-danger text-white not-data-disabled:hover:bg-danger-strong data-disabled:bg-red-300",
  ghost: "text-neutral-700 not-data-disabled:hover:bg-neutral-100 data-disabled:text-neutral-400",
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
        "data-disabled:cursor-not-allowed",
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

const buttonLinkClass = (variant: ButtonVariant) =>
  cx(
    "inline-flex items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium",
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600",
    BUTTON[variant],
  );

/** The same for what the server answers, such as a download: the app's router leaves it alone. */
export function ButtonAnchor({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} className={buttonLinkClass("secondary")}>
      {children}
    </a>
  );
}

/** A link that looks like a Button, for a page action that opens another page (D-145). */
export function ButtonLink({
  href,
  variant = "secondary",
  className,
  children,
}: {
  href: string;
  variant?: ButtonVariant;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link href={href} className={cx(buttonLinkClass(variant), className)}>
      {children}
    </Link>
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
  beside,
  className,
  ...input
}: FieldProps & {
  /** Buttons in one row with the input; the description and the error stay below, at full width. */
  beside?: ReactNode;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "className">) {
  return (
    <Field.Root invalid={Boolean(error)} className={cx("flex flex-col gap-1", className)}>
      <Field.Label className="text-sm font-medium text-neutral-800">{label}</Field.Label>
      {beside === undefined ? (
        <Field.Control className={CONTROL} {...input} />
      ) : (
        <div className="flex items-center gap-2">
          <Field.Control className={cx(CONTROL, "min-w-0 flex-1")} {...input} />
          {beside}
        </div>
      )}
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
  live = true,
  children,
}: {
  tone?: "error" | "info" | "success" | "warning";
  /** False inside a region that is announced as a whole. */
  live?: boolean;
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
      role={live ? (tone === "error" ? "alert" : "status") : undefined}
      className={cx("rounded-md border p-3 text-sm", tones[tone])}
    >
      {title && <p className="font-medium">{title}</p>}
      {children && <div className={title ? "mt-1" : undefined}>{children}</div>}
    </div>
  );
}

export function Badge({
  tone = "gray",
  title,
  children,
}: {
  tone?: "gray" | "blue" | "green" | "amber" | "red";
  title?: string | undefined;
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
      title={title}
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
  tone = "primary",
  className,
}: {
  value: number | null;
  /** The accessible name, e.g. "Upload progress". */
  label: string;
  /** Shown beside the bar and read out instead of the percentage, e.g. "12 MB of 40 MB". */
  valueText?: string;
  /** Never the only sign: the words beside the bar say what the colour says. */
  tone?: "primary" | "warning" | "danger";
  className?: string;
}) {
  const fill = {
    primary: "bg-primary-600",
    warning: "bg-amber-600 dark:bg-amber-500",
    danger: "bg-red-600",
  }[tone];
  const percent = value === null ? null : Math.round(Math.min(Math.max(value, 0), 1) * 1000) / 10;
  return (
    <Progress.Root
      value={percent}
      aria-label={label}
      {...(valueText ? { getAriaValueText: () => valueText } : {})}
      className={cx("flex items-center gap-2", className)}
    >
      <Progress.Track className="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-neutral-200">
        <Progress.Indicator
          data-tone={tone}
          className={cx("block h-full rounded-full transition-[width]", fill)}
        />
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
  const strip = useRef<HTMLUListElement>(null);
  /** On a narrow screen the row scrolls by itself: brings a tab into view, and never moves the page. */
  const show = (tab: Element | null | undefined) => {
    const row = strip.current;
    if (!row || !tab) return;
    const [seen, own] = [row.getBoundingClientRect(), tab.getBoundingClientRect()];
    if (own.left < seen.left) row.scrollLeft -= seen.left - own.left;
    else if (own.right > seen.right) row.scrollLeft += own.right - seen.right;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when another tab is the current one.
  useEffect(() => {
    const showCurrent = () => show(strip.current?.querySelector("[aria-current=page]"));
    showCurrent();
    // The tabs get their real widths with the font.
    void document.fonts?.ready.then(showCurrent);
  }, [current]);
  return (
    <nav aria-label={label} className="mb-6 border-b border-neutral-200">
      <ul
        ref={strip}
        className="-mb-px flex gap-4 max-md:overflow-x-auto max-md:whitespace-nowrap max-md:[scrollbar-width:thin]"
      >
        {tabs.map((item) => (
          <li key={item.value}>
            <Link
              href={item.href}
              aria-current={item.value === current ? "page" : undefined}
              onFocus={(event) => show(event.currentTarget)}
              className={cx(
                "inline-block border-b-2 px-1 pb-2 text-sm font-medium",
                "focus-visible:outline-2 focus-visible:outline-primary-600 max-md:-outline-offset-2",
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

/** One step of a page's breadcrumb trail; the current page has no `href`. */
export interface Crumb {
  label: string;
  href?: string | undefined;
}

/** An action in a page header's "More actions" menu. Danger items come last, after a separator. */
export interface PageMenuItem {
  /** Where labels may repeat. */
  key?: string | undefined;
  label: string;
  onSelect: () => void;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  icon?: ReactNode;
  /** A second line, e.g. why the action is disabled. */
  hint?: string | undefined;
}

/**
 * The top of every signed-in page (D-145): an optional breadcrumb trail, the
 * title with its status badges, a description, the page's actions and a "⋯"
 * menu for secondary and destructive ones. Everything wraps on small screens.
 */
export function PageHeader({
  title,
  description,
  actions,
  breadcrumbs,
  badges,
  menu,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  breadcrumbs?: Crumb[] | undefined;
  /** Status badges shown beside the title. */
  badges?: ReactNode;
  menu?: PageMenuItem[] | undefined;
}) {
  const hasMenu = menu !== undefined && menu.length > 0;
  return (
    <div className="mb-6">
      {breadcrumbs && breadcrumbs.length > 0 && <Breadcrumbs items={breadcrumbs} />}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="min-w-0 text-xl font-semibold break-words text-neutral-900">{title}</h1>
            {badges && <div className="flex flex-wrap items-center gap-1.5">{badges}</div>}
          </div>
          {description && <div className="mt-1 text-sm text-neutral-600">{description}</div>}
        </div>
        {(actions || hasMenu) && (
          <div className="flex flex-wrap items-center gap-2">
            {actions}
            {hasMenu && <ActionsMenu items={menu} />}
          </div>
        )}
      </div>
    </div>
  );
}

/** A breadcrumb trail: an ordered list of links, the last step marked as the current page. */
export function Breadcrumbs({ items, className }: { items: Crumb[]; className?: string }) {
  return (
    <nav aria-label="Breadcrumb" className={cx("mb-1.5 min-w-0 text-sm", className)}>
      <ol className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-neutral-500">
        {items.map((item, index) => {
          const last = index === items.length - 1;
          return (
            <li
              key={`${item.href ?? ""}|${item.label}`}
              className="flex min-w-0 items-center gap-1"
            >
              {item.href ? (
                <Link
                  href={item.href}
                  title={item.label}
                  className="block max-w-[16rem] truncate rounded text-link hover:underline focus-visible:outline-2 focus-visible:outline-primary-600"
                >
                  {item.label}
                </Link>
              ) : (
                <span
                  title={item.label}
                  aria-current={last ? "page" : undefined}
                  className="block max-w-[16rem] truncate text-neutral-700"
                >
                  {item.label}
                </span>
              )}
              {!last && (
                <LuChevronRight className="size-3.5 shrink-0 text-neutral-400" aria-hidden />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

const PAGE_MENU_ITEM =
  "flex cursor-default items-center gap-2 px-3 py-1.5 text-sm outline-none select-none " +
  "data-highlighted:bg-neutral-100 data-disabled:text-neutral-400";

/** The "⋯" menu of a page header, or of one item on a page (Base UI Menu). */
export function ActionsMenu({
  items,
  label = "More actions",
  compact = false,
}: {
  items: PageMenuItem[];
  /** Names the button for screen readers. */
  label?: string;
  /** Without a border and small, beside a row's icon buttons. */
  compact?: boolean;
}) {
  const plain = items.filter((item) => !item.danger);
  const danger = items.filter((item) => item.danger);
  const render = (item: PageMenuItem) => (
    <Menu.Item
      key={item.key ?? item.label}
      disabled={item.disabled}
      onClick={item.onSelect}
      className={cx(PAGE_MENU_ITEM, item.danger ? "text-danger" : "text-neutral-900")}
    >
      {item.icon}
      {item.hint ? (
        <span>
          {item.label}
          <span className="block max-w-56 text-xs text-neutral-500">{item.hint}</span>
        </span>
      ) : (
        item.label
      )}
    </Menu.Item>
  );
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={label}
        className={cx(
          "inline-flex shrink-0 items-center justify-center rounded-md hover:text-neutral-900",
          compact
            ? "p-1 text-neutral-600 hover:bg-neutral-100"
            : "size-9 border border-neutral-300 bg-surface text-neutral-700 hover:bg-neutral-50",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600",
        )}
      >
        <LuEllipsis className="size-4" aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50 outline-none">
          <Menu.Popup className="max-h-(--available-height) min-w-44 overflow-y-auto rounded-md border border-neutral-200 bg-surface py-1 shadow-lg outline-none">
            {plain.map(render)}
            {plain.length > 0 && danger.length > 0 && (
              <Menu.Separator className="my-1 h-px bg-neutral-200" />
            )}
            {danger.map(render)}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

export interface MenuGroup {
  label: string;
  items: PageMenuItem[];
}

/** A button as wide as its place, whose menu offers much, in columns of named groups. */
export function MenuButton({ columns, children }: { columns: MenuGroup[][]; children: ReactNode }) {
  return (
    // Open, the menu puts more beside the button, which would get the margins around it.
    <div>
      <Menu.Root>
        <Menu.Trigger render={<Button className="group w-full" />}>
          {children}
          <LuChevronDown
            className="size-4 text-neutral-500 group-data-popup-open:rotate-180"
            aria-hidden
          />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner sideOffset={6} className="z-50 outline-none">
            <Menu.Popup className="flex max-h-(--available-height) w-(--anchor-width) items-start overflow-y-auto rounded-md border border-neutral-200 bg-surface py-1 shadow-lg outline-none">
              {columns.map((groups) => (
                <div key={groups[0]?.label} className="min-w-0 flex-1">
                  {groups.map((group) => (
                    <Menu.Group key={group.label} className="pb-1.5">
                      <Menu.GroupLabel className="px-3 pt-1.5 pb-1 text-xs text-neutral-500">
                        {group.label}
                      </Menu.GroupLabel>
                      {group.items.map((item) => (
                        <Menu.Item
                          key={item.key ?? item.label}
                          disabled={item.disabled}
                          onClick={item.onSelect}
                          className={cx(PAGE_MENU_ITEM, "text-neutral-900")}
                        >
                          {item.icon}
                          {item.label}
                        </Menu.Item>
                      ))}
                    </Menu.Group>
                  ))}
                </div>
              ))}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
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
  confirmDisabled = false,
  finalFocus,
  focusCancel = false,
  onConfirm,
  alternative,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  /** A second way to go on, between Cancel and the confirm button. */
  alternative?: { label: string; busy?: boolean; onClick: () => void } | undefined;
  cancelLabel?: string;
  tone?: "primary" | "danger";
  busy?: boolean;
  /** Off until the dialog can say what the action does, e.g. while it loads. */
  confirmDisabled?: boolean;
  /** Where the focus goes as it closes, when what opened it is gone; true: back to that. */
  finalFocus?: (() => HTMLElement | null | boolean) | undefined;
  /** Start on Cancel, also when the text has a control of its own that comes and goes. */
  focusCancel?: boolean | undefined;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 bg-black/30" />
        <AlertDialog.Popup
          {...(finalFocus && { finalFocus })}
          {...(focusCancel && { initialFocus: cancel })}
          className="fixed top-1/2 left-1/2 max-h-[calc(100dvh-2rem)] w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg bg-surface p-5 shadow-xl"
        >
          <AlertDialog.Title className="text-base font-semibold text-neutral-900">
            {title}
          </AlertDialog.Title>
          {children && (
            <AlertDialog.Description render={<div />} className="mt-2 text-sm text-neutral-600">
              {children}
            </AlertDialog.Description>
          )}
          {alternative ? (
            // Three actions don't fit one row: stacked, the main one first.
            <div className="mt-5 flex flex-col gap-2">
              <Button
                variant={tone}
                busy={busy}
                disabled={confirmDisabled || alternative.busy === true}
                onClick={onConfirm}
              >
                {confirmLabel}
              </Button>
              <Button
                variant="secondary"
                busy={alternative.busy === true}
                disabled={busy}
                onClick={alternative.onClick}
              >
                {alternative.label}
              </Button>
              <AlertDialog.Close
                render={<Button variant="secondary" disabled={busy || alternative.busy === true} />}
              >
                {cancelLabel}
              </AlertDialog.Close>
            </div>
          ) : (
            <div className="mt-5 flex justify-end gap-2">
              <AlertDialog.Close render={<Button ref={cancel} variant="secondary" />}>
                {cancelLabel}
              </AlertDialog.Close>
              <Button variant={tone} busy={busy} disabled={confirmDisabled} onClick={onConfirm}>
                {confirmLabel}
              </Button>
            </div>
          )}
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
  wide = false,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  submitLabel: string;
  /** Room for two columns. */
  wide?: boolean;
  busy?: boolean;
  submitDisabled?: boolean;
  onSubmit: () => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup
          className={cx(
            "fixed top-1/2 left-1/2 max-h-[calc(100dvh-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg bg-surface p-5 shadow-xl",
            wide ? "w-[min(60rem,calc(100vw-2rem))]" : "w-[min(28rem,calc(100vw-2rem))]",
          )}
        >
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
/** The short form, `#abc`, which is read as `#aabbcc` when the field is left. */
const SHORT_HEX = /^#[0-9a-fA-F]{3}$/;
/** With a transparency at its end. */
const ALPHA_HEX = /^#(?:[0-9a-fA-F]{4}|[0-9a-fA-F]{8})$/;

/**
 * A colour: the browser's colour picker and the same colour as `#rrggbb` text,
 * so it can be read, typed and pasted. Both controls are labelled.
 */
export function ColorField({
  label,
  value,
  onChange,
  unset = false,
  onClear,
  placeholder,
  disabled,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** No colour is chosen: the swatch is hatched and the text is empty, whatever `value` is. */
  unset?: boolean | undefined;
  /** An emptied text takes the colour off. Without it, an empty text is refused as any other. */
  onClear?: (() => void) | undefined;
  placeholder?: string | undefined;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const current = unset ? "" : value;
  const [text, setText] = useState(current);
  const [editing, setEditing] = useState(false);
  /** What was left in the field and is no colour: the last one is back, which is said until it changes. */
  const [refused, setRefused] = useState<{ text: string; kept: string } | null>(null);
  const note = !editing && refused?.kept === current ? refused.text : null;
  const shown = editing ? text : current;
  const cleared = text === "" && (onClear !== undefined || unset);
  // The short form is on its way to a colour: it counts once the field is left.
  const invalid = editing && !HEX.test(text) && !SHORT_HEX.test(text) && !cleared;
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={`${id}-text`} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <span className="relative h-8 w-10 shrink-0">
          <input
            type="color"
            aria-label={`${label} (picker)`}
            value={!unset && HEX.test(value) ? value.toLowerCase() : "#000000"}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
            className={cx(
              "h-8 w-10 cursor-pointer rounded border border-neutral-300 bg-surface p-0.5 disabled:cursor-not-allowed",
              // Still there to click and to tab to, under the hatching.
              unset && "peer opacity-0",
            )}
          />
          {unset && (
            <span
              aria-hidden
              data-unset
              className="pointer-events-none absolute inset-0 rounded border border-dashed border-neutral-400 outline-offset-2 outline-primary-600 peer-focus-visible:outline-2 bg-[repeating-linear-gradient(135deg,transparent_0_4px,var(--color-neutral-300)_4px_5px)]"
            />
          )}
        </span>
        <BaseInput
          id={`${id}-text`}
          type="text"
          inputMode="text"
          spellCheck={false}
          value={shown}
          placeholder={placeholder}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-error` : note !== null ? `${id}-note` : undefined}
          onFocus={() => {
            setRefused(null);
            setText(current);
            setEditing(true);
          }}
          onChange={(event) => {
            const next = event.target.value.trim();
            setText(next);
            if (HEX.test(next)) onChange(next.toLowerCase());
            else if (next === "" && !unset) onClear?.();
          }}
          onBlur={() => {
            setEditing(false);
            // Only once it is left: `#abc` is also how `#abcdef` begins.
            if (SHORT_HEX.test(text)) {
              onChange(text.toLowerCase().replace(/[0-9a-f]/g, (digit) => digit + digit));
            } else if (invalid) setRefused({ text, kept: current });
          }}
          className={cx(CONTROL, "font-mono", invalid && "border-red-500")}
        />
      </div>
      {invalid && (
        <p id={`${id}-error`} className="text-xs text-red-600">
          {ALPHA_HEX.test(text)
            ? "Use six digits, #rrggbb. A colour here can't be see-through."
            : "Use the form #rrggbb."}
        </p>
      )}
      <div role="status" className="text-xs text-amber-800 empty:hidden">
        {note !== null && (
          <p id={`${id}-note`} className="[overflow-wrap:anywhere]">
            {ALPHA_HEX.test(note)
              ? `The end of ${note} makes it see-through, which a colour here can't be.`
              : note === ""
                ? "A colour is needed here."
                : `“${note}” is not a colour like #rrggbb.`}{" "}
            {current === "" ? "No colour is set." : `The colour is ${current}.`}
          </p>
        )}
      </div>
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
