import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";
import { clearToastsForTests } from "../ui/toast.tsx";

// findBy… and waitFor wait 1 s by default; on a busy CI machine a render can take
// longer than that without anything being wrong.
configure({ asyncUtilTimeout: 3000 });

afterEach(() => {
  cleanup();
  clearToastsForTests();
});
