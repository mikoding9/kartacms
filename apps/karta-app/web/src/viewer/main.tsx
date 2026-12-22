/**
 * Entry of the viewer page (D-073), viewer.html. It serves two things, each
 * loaded only on its own routes:
 * - /m/{slug}: the shared map viewer (ViewerApp);
 * - /explore and /explore/…: the public catalogue (D-122, src/explore/).
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { isExplorePath } from "../explore/paths.ts";

const root = document.getElementById("viewer");
if (!root) throw new Error("Missing #viewer element");

if (isExplorePath(window.location.pathname)) {
  void import("../explore/explore-page.tsx").then(({ mountExplore }) => mountExplore(root));
} else {
  void Promise.all([import("./ViewerApp.tsx"), import("./viewer.css")]).then(([{ ViewerApp }]) =>
    createRoot(root).render(
      <StrictMode>
        <ViewerApp />
      </StrictMode>,
    ),
  );
}
