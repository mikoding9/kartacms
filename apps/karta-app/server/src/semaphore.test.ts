import { expect, it } from "vitest";
import { createSemaphore } from "./semaphore.js";

it("runs at most `slots` at a time, in order, and frees the slot of work that fails", async () => {
  const slot = createSemaphore(2);
  const started: number[] = [];
  const finish: ((fail?: boolean) => void)[] = [];
  const all = [0, 1, 2, 3].map((n) =>
    slot(async () => {
      started.push(n);
      await new Promise<void>((resolve, reject) => {
        finish[n] = (fail) => (fail ? reject(new Error("failed")) : resolve());
      });
      return n;
    }),
  );
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  await settle();
  expect(started).toEqual([0, 1]);
  finish[1]?.(true);
  await expect(all[1]).rejects.toThrow("failed");
  await settle();
  expect(started).toEqual([0, 1, 2]);
  finish[0]?.();
  await settle();
  expect(started).toEqual([0, 1, 2, 3]);
  finish[2]?.();
  finish[3]?.();
  expect(await Promise.all([all[0], all[2], all[3]])).toEqual([0, 2, 3]);
  expect(await slot(async () => "free")).toBe("free");
});
