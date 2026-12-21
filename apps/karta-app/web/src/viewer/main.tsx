/** Entry of the shared map viewer (D-073): viewer.html, served at /m/{slug}. */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ViewerApp } from "./ViewerApp.tsx";
import "./viewer.css";

const root = document.getElementById("viewer");
if (!root) throw new Error("Missing #viewer element");

createRoot(root).render(
  <StrictMode>
    <ViewerApp />
  </StrictMode>,
);
