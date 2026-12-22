/**
 * Short notices that outlive the screen that raised them, e.g. "Export started"
 * after its dialog closed. The shell shows them in a corner; each can be dismissed
 * and goes by itself after a while.
 */
import { type ReactNode, useEffect } from "react";
import { LuX } from "react-icons/lu";
import { create } from "zustand";

interface Toast {
  id: number;
  tone: "success" | "error";
  content: ReactNode;
}

interface ToastState {
  toasts: Toast[];
}

const useToastStore = create<ToastState>(() => ({ toasts: [] }));
let nextId = 1;

/** How long a toast stays. */
export const TOAST_MS = 8000;

export function showToast(content: ReactNode, tone: Toast["tone"] = "success"): void {
  const toast = { id: nextId++, tone, content };
  useToastStore.setState((state) => ({ toasts: [...state.toasts, toast] }));
}

function dismiss(id: number) {
  useToastStore.setState((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }));
}

export function clearToastsForTests(): void {
  useToastStore.setState({ toasts: [] });
}

export function Toaster() {
  const toasts = useToastStore((state) => state.toasts);
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2"
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
    </div>
  );
}

function ToastItem({ toast }: { toast: Toast }) {
  useEffect(() => {
    const timer = setTimeout(() => dismiss(toast.id), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast.id]);
  return (
    <div
      role="status"
      className={
        "pointer-events-auto flex items-start gap-3 rounded-md border p-3 text-sm shadow-lg " +
        (toast.tone === "error"
          ? "border-red-200 bg-red-50 text-red-800"
          : "border-green-200 bg-green-50 text-green-900")
      }
    >
      <div className="flex-1">{toast.content}</div>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismiss(toast.id)}
        className="rounded p-0.5 hover:bg-black/5 focus-visible:outline-2 focus-visible:outline-primary-600"
      >
        <LuX className="size-4" aria-hidden />
      </button>
    </div>
  );
}
