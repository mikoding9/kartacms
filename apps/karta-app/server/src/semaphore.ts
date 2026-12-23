/** Runs work with at most `slots` at a time; the rest waits its turn, in order. */
export type Semaphore = <T>(work: () => Promise<T>) => Promise<T>;

export function createSemaphore(slots: number): Semaphore {
  let free = slots;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      // The slot passes straight to the next in line, so nobody can jump in.
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}
