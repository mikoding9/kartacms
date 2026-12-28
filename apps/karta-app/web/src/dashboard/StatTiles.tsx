import type { IconType } from "react-icons";
import {
  LuCircleAlert,
  LuDatabase,
  LuLayers,
  LuLoader,
  LuMap,
  LuPalette,
  LuUsers,
} from "react-icons/lu";
import { Link } from "wouter";
import { SkeletonBar } from "../ui/skeleton.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import type { Stats } from "./types.ts";

interface Tile {
  label: string;
  value: string;
  icon: IconType;
  href?: string;
  /** Draws the tile in the warning tone, e.g. failed jobs. */
  alert?: boolean;
}

const number = (n: number) => n.toLocaleString();

/** The tiles in order; admin-only figures only when the server sent them. */
export function tilesFor(stats: Stats): Tile[] {
  const tiles: Tile[] = [
    { label: "Layers", value: number(stats.layers), icon: LuLayers, href: "/layers" },
    { label: "Maps", value: number(stats.maps), icon: LuMap, href: "/maps" },
    { label: "Styles", value: number(stats.styles), icon: LuPalette },
  ];
  if (stats.users !== null) {
    tiles.push({
      label: "Users",
      value: number(stats.users),
      icon: LuUsers,
      href: "/access/users",
    });
  }
  if (stats.storageBytes !== null) {
    tiles.push({
      label: "Storage used",
      value: formatBytes(stats.storageBytes),
      icon: LuDatabase,
      href: "/files/uploads",
    });
  }
  if (stats.jobs) {
    tiles.push({
      label: "Running jobs",
      value: number(stats.jobs.running),
      icon: LuLoader,
      href: "/jobs?status=running",
    });
    tiles.push({
      label: "Failed in 24 h",
      value: number(stats.jobs.failed24h),
      icon: LuCircleAlert,
      href: "/jobs?status=failed",
      alert: stats.jobs.failed24h > 0,
    });
  }
  return tiles;
}

const TILE =
  "flex h-full items-center gap-3 rounded-lg border border-neutral-200 bg-surface px-4 py-3 shadow-sm xl:gap-2 xl:px-3 2xl:gap-3 2xl:px-4";

export function StatTiles({ stats }: { stats: Stats | undefined }) {
  if (!stats) {
    return (
      <div
        aria-hidden
        className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7"
      >
        {["a", "b", "c", "d"].map((key) => (
          <div key={key} className={TILE}>
            <div className="flex w-full flex-col gap-2">
              <SkeletonBar className="h-3 w-16" />
              <SkeletonBar className="h-5 w-10" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <ul
      aria-label="Figures"
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7"
    >
      {tilesFor(stats).map((tile) => {
        const Icon = tile.icon;
        const body = (
          <>
            <Icon
              aria-hidden
              className={`size-5 shrink-0 ${tile.alert ? "text-red-600" : "text-neutral-500"}`}
            />
            <div className="min-w-0">
              <p className="text-xs text-neutral-600">{tile.label}</p>
              <p
                className={`text-lg font-semibold tabular-nums ${tile.alert ? "text-red-700" : "text-neutral-900"}`}
              >
                {tile.value}
              </p>
            </div>
          </>
        );
        return (
          <li key={tile.label}>
            {tile.href ? (
              <Link
                href={tile.href}
                className={`${TILE} hover:border-neutral-300 hover:bg-neutral-50 focus-visible:outline-2 focus-visible:outline-primary-600`}
              >
                {body}
              </Link>
            ) : (
              <div className={TILE}>{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
