import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { clearToastsForTests } from "../ui/toast.tsx";

afterEach(() => {
  cleanup();
  clearToastsForTests();
});
