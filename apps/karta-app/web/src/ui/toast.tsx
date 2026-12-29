/**
 * The result of something the user did, e.g. "Saved." or "The basemap could
 * not be deleted" (Base UI Toast, D-140, D-142). The shell shows them in the
 * bottom-right corner. Errors stay until dismissed and are announced at once;
 * the others go by themselves after a while, paused while hovered. One manager
 * for the app, so `toast.*` works from anywhere, not only inside React.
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
    <Toast.Provider toastManager={manager} timeout={TOAST_MS} limit={4}>
      <Toast.Portal>
        <Toast.Viewport className="fixed bottom-4 left-1/2 z-50 flex w-[min(24rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2 outline-none">
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function ToastList() {
  const { toasts } = Toast.useToastManager();
  return toasts.map((item) => {
    const { className, icon: Icon } = TONES[toneOf(item.type)];
    return (
      <Toast.Root
        key={item.id}
        toast={item}
        className={
          "flex items-start gap-3 rounded-md border p-3 text-sm shadow-lg " +
          "transition-[opacity,translate] duration-200 motion-reduce:transition-none " +
          "data-ending-style:opacity-0 data-starting-style:translate-y-2 data-starting-style:opacity-0 " +
          "data-limited:hidden " +
          className
        }
      >
        <Toast.Content className="flex flex-1 items-start gap-2.5">
          <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div className="flex-1">
            {item.title !== undefined && <Toast.Title render={<p />} className="font-medium" />}
            <Toast.Description
              render={<div />}
              className={item.title === undefined ? undefined : "mt-1"}
            />
          </div>
          <Toast.Close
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
