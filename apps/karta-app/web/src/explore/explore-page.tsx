/** Mounts the explore pages; loaded by the viewer entry for /explore* (src/viewer/main.tsx). */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ExploreApp } from "./ExploreApp.tsx";
import "./explore.css";

export function mountExplore(root: HTMLElement) {
  createRoot(root).render(
    <StrictMode>
      <ExploreApp />
    </StrictMode>,
  );
}
