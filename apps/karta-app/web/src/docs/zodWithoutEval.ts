/**
 * Scalar brings zod, which tries `Function("")` to see whether it may compile its
 * checks. The page's policy refuses that (D-182) and zod goes on without, but the
 * browser reports a violation each time. zod reads this setting first; it must be
 * there before Scalar's chunks load.
 */
export function zodWithoutEval(): void {
  const scope = globalThis as { __zod_globalConfig?: { jitless?: boolean } };
  scope.__zod_globalConfig = { ...scope.__zod_globalConfig, jitless: true };
}
