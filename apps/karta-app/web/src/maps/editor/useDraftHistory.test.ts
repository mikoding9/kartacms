import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JOIN_MS, MAX_STEPS, useDraftHistory } from "./useDraftHistory.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const start = () => renderHook(() => useDraftHistory(() => "a")).result;

it("goes back and forth, and a new change ends the way forward", () => {
  const history = start();
  act(() => history.current.change(() => "b"));
  act(() => history.current.change(() => "c"));
  act(() => history.current.undo());
  expect(history.current.draft).toBe("b");
  act(() => history.current.undo());
  expect(history.current.draft).toBe("a");
  expect(history.current.canUndo).toBe(false);
  act(() => history.current.redo());
  expect(history.current.draft).toBe("b");
  act(() => history.current.change(() => "d"));
  expect(history.current.canRedo).toBe(false);
});

it("joins quick changes of the same thing, and no others", () => {
  const history = start();
  act(() => history.current.change(() => "ab", "title"));
  act(() => history.current.change(() => "abc", "title"));
  act(() => history.current.change(() => "abc!", "slug"));
  vi.advanceTimersByTime(JOIN_MS + 1);
  act(() => history.current.change(() => "abc!!", "slug"));
  act(() => history.current.undo());
  expect(history.current.draft).toBe("abc!");
  act(() => history.current.undo());
  expect(history.current.draft).toBe("abc");
  act(() => history.current.undo());
  expect(history.current.draft).toBe("a");
});

it("makes no step of a change that changes nothing, nor of what was saved", () => {
  const history = start();
  act(() => history.current.change((draft) => draft));
  act(() => history.current.replace("saved"));
  expect(history.current.draft).toBe("saved");
  expect(history.current.canUndo).toBe(false);
});

it("keeps a limited number of steps", () => {
  const history = start();
  for (let i = 0; i < MAX_STEPS + 5; i++) act(() => history.current.change(() => `${i}`));
  for (let i = 0; i < MAX_STEPS; i++) act(() => history.current.undo());
  expect(history.current.draft).toBe("4");
  expect(history.current.canUndo).toBe(false);
});
