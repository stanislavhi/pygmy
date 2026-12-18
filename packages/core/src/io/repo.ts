import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";

/** One chat per repo: all git worktrees share the common git dir; non-git dirs use cwd. */
export function repoKey(cwd: string): string {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (common) return dirname(common);
  } catch {}
  return cwd;
}

/** Injective: a readable basename plus the first 12 hex of sha256(key). */
export const slugOf = (key: string): string => {
  const name = basename(key).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 40) || "root";
  return `${name}-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
};

/** The folder of one chat under `root` (pi adapter: ~/.pi/agent/pygmy); the root belongs to the adapter. */
export const chatDir = (root: string, key: string): string => join(root, slugOf(key));
