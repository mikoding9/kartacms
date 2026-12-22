/**
 * Short notices that outlive the screen that raised them, e.g. "Export started"
 * after its dialog closed (Base UI Toast, D-140). The shell shows them in a
 * corner; each can be dismissed and goes by itself after a while. One manager
 * for the app, so `showToast` works from anywhere, not only inside React.
 */
import { Toast } from "@base-ui/react/toast";
import type { ReactNode } from "react";
import { LuX } from "react-icons/lu";

type Tone = "success" | "error";

/** How long a toast stays. */
export const TOAST_MS = 8000;

const manager = Toast.createToastManager();

export function showToast(content: ReactNode, tone: Tone = "success"): void {
  manager.add({ description: content, type: tone, timeout: TOAST_MS });
}

export function clearToastsForTests(): void {
  manager.close();
}

export function Toaster() {
  return (
    <Toast.Provider toastManager={manager} timeout={TOAST_MS}>
      <Toast.Portal>
        <Toast.Viewport className="fixed right-4 bottom-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2 outline-none">
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function ToastList() {
  const { toasts } = Toast.useToastManager();
  return toasts.map((toast) => (
    <Toast.Root
      key={toast.id}
      toast={toast}
      className={
        "flex items-start gap-3 rounded-md border p-3 text-sm shadow-lg transition-opacity " +
        "data-ending-style:opacity-0 data-starting-style:opacity-0 " +
        (toast.type === "error"
          ? "border-red-200 bg-red-50 text-red-800"
          : "border-green-200 bg-green-50 text-green-900")
      }
    >
      <Toast.Content className="flex flex-1 items-start gap-3">
        <Toast.Description render={<div />} className="flex-1" />
        <Toast.Close
          aria-label="Dismiss"
          className="rounded p-0.5 hover:bg-black/5 focus-visible:outline-2 focus-visible:outline-primary-600"
        >
          <LuX className="size-4" aria-hidden />
        </Toast.Close>
      </Toast.Content>
    </Toast.Root>
  ));
}
