/**
 * The result of something the user did, e.g. "Saved." or "The basemap could
 * not be deleted" (Base UI Toast, D-140, D-142). The shell shows them at the
 * bottom centre. Errors stay until dismissed and are announced at once;
 * the others go by themselves after a while, paused while hovered. Several at
 * once are a stack: the newest in front, the older ones showing their edge
 * behind it. Hovering or focusing it spreads them out. One manager for the
 * app, so `toast.*` works from anywhere, not only inside React.
 *
 * Inline alerts remain for what is not the result of an action: a page that
 * could not load, an error beside a field in an open form, a standing warning.
 */
import { Toast } from "@base-ui/react/toast";
import type { ReactNode } from "react";
import type { IconType } from "react-icons";
import { LuCircleAlert, LuCircleCheck, LuInfo, LuTriangleAlert, LuX } from "react-icons/lu";

export type ToastTone = "success" | "error" | "info" | "warning";

/** How long a toast other than an error stays. */
export const TOAST_MS = 8000;

const manager = Toast.createToastManager();

/** Shows a toast; `title` is a short bold line above the content, as on `Alert`. Returns its id, for `closeToast`. */
export function showToast(
  content: ReactNode,
  tone: ToastTone = "success",
  title?: ReactNode | undefined,
): string {
  const error = tone === "error";
  return manager.add({
    ...(title === undefined ? {} : { title }),
    description: content,
    type: tone,
    // An error stays until dismissed, and interrupts the screen reader.
    timeout: error ? 0 : TOAST_MS,
    priority: error ? "high" : "low",
  });
}

/** Takes a toast away that is no longer true. */
export function closeToast(id: string): void {
  manager.close(id);
}

type Show = (content: ReactNode, title?: ReactNode | undefined) => string;

export const toast: Record<ToastTone, Show> = {
  success: (content, title) => showToast(content, "success", title),
  error: (content, title) => showToast(content, "error", title),
  info: (content, title) => showToast(content, "info", title),
  warning: (content, title) => showToast(content, "warning", title),
};

export function clearToastsForTests(): void {
  manager.close();
}

/** The same tones as `Alert`, so a toast and an inline alert of one kind look alike. */
const TONES: Record<ToastTone, { className: string; icon: IconType }> = {
  error: { className: "border-red-200 bg-red-50 text-red-800", icon: LuCircleAlert },
  warning: { className: "border-amber-200 bg-amber-50 text-amber-900", icon: LuTriangleAlert },
  info: { className: "border-primary-200 bg-primary-50 text-primary-900", icon: LuInfo },
  success: { className: "border-green-200 bg-green-50 text-green-900", icon: LuCircleCheck },
};

const toneOf = (type: string | undefined): ToastTone =>
  type === "error" || type === "warning" || type === "info" ? type : "success";

export function Toaster() {
  return (
    <Toast.Provider toastManager={manager} timeout={TOAST_MS} limit={3}>
      <Toast.Portal>
        <Toast.Viewport className="fixed bottom-4 left-1/2 z-50 w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 outline-none">
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

/**
 * The stack, after Base UI's example. Each toast lies at the bottom of the
 * viewport; its index (0 is the newest) moves it up a little and makes it
 * smaller. Spread out, each one stands above those before it.
 */
const STACK = [
  "[--gap:0.5rem] [--peek:0.625rem]",
  "[--scale:calc(max(0,1-var(--toast-index)*0.06))]",
  "[--height:var(--toast-frontmost-height,var(--toast-height))]",
  "[--spread:calc(var(--toast-swipe-movement-y)-var(--toast-offset-y)-var(--toast-index)*var(--gap))]",
  "[--stacked:calc(var(--toast-swipe-movement-y)-var(--toast-index)*var(--peek)-(1-var(--scale))*var(--height))]",
  "absolute inset-x-0 bottom-0 z-[calc(1000-var(--toast-index))] origin-bottom",
  "h-(--height) data-expanded:h-(--toast-height)",
  "[transform:translate(var(--toast-swipe-movement-x),var(--stacked))_scale(var(--scale))]",
  "data-expanded:[transform:translate(var(--toast-swipe-movement-x),var(--spread))]",
  // The space between two toasts belongs to the stack, so it stays spread out.
  "after:absolute after:inset-x-0 after:top-full after:h-[calc(var(--gap)+1px)] after:content-['']",
  "[transition:transform_0.4s_cubic-bezier(0.22,1,0.36,1),opacity_0.3s,height_0.15s] motion-reduce:transition-none",
  "data-limited:opacity-0 data-ending-style:opacity-0 data-starting-style:opacity-0",
  "data-starting-style:[transform:translateY(100%)]",
].join(" ");

/**
 * Base UI hides an error from screen readers until the keyboard's focus is in it, and
 * Dismiss while the stack is closed, though Tab reaches both (mui/base-ui#5659): what
 * can have the focus must not be hidden. To be taken out when Base UI no longer does it.
 */
const SEEN = { "aria-hidden": false } as const;
/**
 * It hid the error because Base UI already reads its text out at once, from a copy
 * beside the stack. So the stack's own, slower reading leaves the error out.
 */
const SAID_ONCE = { "aria-live": "off" } as const;

function ToastList() {
  const { toasts } = Toast.useToastManager();
  return toasts.map((item) => {
    const { className, icon: Icon } = TONES[toneOf(item.type)];
    return (
      <Toast.Root
        key={item.id}
        toast={item}
        {...SEEN}
        {...(item.priority === "high" ? SAID_ONCE : {})}
        className={`${STACK} rounded-md border text-sm shadow-lg select-none ${className}`}
      >
        <Toast.Content className="flex items-start gap-2.5 overflow-hidden p-3 transition-opacity duration-200 data-behind:opacity-0 data-expanded:opacity-100 motion-reduce:transition-none">
          <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1 wrap-anywhere">
            {item.title !== undefined && <Toast.Title render={<p />} className="font-medium" />}
            <Toast.Description
              render={<div />}
              className={item.title === undefined ? undefined : "mt-1"}
            />
          </div>
          <Toast.Close
            {...SEEN}
            aria-label="Dismiss"
            className="rounded p-0.5 hover:bg-black/5 focus-visible:outline-2 focus-visible:outline-primary-600 dark:hover:bg-white/10"
          >
            <LuX className="size-4" aria-hidden />
          </Toast.Close>
        </Toast.Content>
      </Toast.Root>
    );
  });
}
