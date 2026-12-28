/**
 * A card's title on one line. What doesn't fit is cut with an ellipsis; while the card
 * (its `group`) is pointed at or has the focus, the title runs to its end and back.
 * It never moves by itself, and jumps instead of running for who asked for less motion.
 */
import type { CSSProperties } from "react";
import "./runningTitle.css";

export function RunningTitle({ children }: { children: string }) {
  return (
    <span className="running-title">
      {/* About as fast for a long title as for a short one: nothing is measured. */}
      <span
        style={{ "--run": `${Math.max(3, children.length / 14).toFixed(1)}s` } as CSSProperties}
      >
        {children}
      </span>
    </span>
  );
}
