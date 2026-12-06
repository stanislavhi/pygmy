import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};
const pidIn = (file: string): number => Number.parseInt(fs.readFileSync(file, "utf8"), 10);

/** Command line of a process, or undefined when `ps` cannot say. */
export function commandOf(pid: number): string | undefined {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}
export const DAEMON_CMD = (cmd: string): boolean => /daemon\.ts/.test(cmd);

/** A pid that can be a pygmy daemon: alive, and (when `ps` tells) with the daemon entry on its command line. A reused pid is neither. */
export function maybeDaemon(pid: number, isCmd: (cmd: string) => boolean = DAEMON_CMD): boolean {
  if (pid === process.pid) return true;
  if (!alive(pid)) return false;
  const cmd = commandOf(pid);
  return cmd === undefined || isCmd(cmd);
}

const YOUNG_MS = 1000;

/**
 * Lock file with our pid in it, held across the daemon's probe, socket publish and daemon.json write. It is written to a temp file and link()ed into
 * place, so it never exists empty; an empty or unreadable one younger than a second is still taken for live. A lock of a dead pid or of a process that
 * is not a daemon (a reused pid) is taken over by renaming it away (one racer wins); if what we moved was a live lock, it goes back. Returns the release.
 */
export async function takeStartLock(home: string, waitMs: number, opts: { holderIsPygmy?: (cmd: string) => boolean } = {}): Promise<() => void> {
  const path = join(home, "start.lock");
  const deadline = Date.now() + waitMs;
  for (;;) {
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      fs.writeFileSync(tmp, String(process.pid), { mode: 0o600 });
      fs.linkSync(tmp, path);
      return () => {
        try {
          if (pidIn(path) === process.pid) fs.rmSync(path, { force: true });
        } catch {}
      };
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    let pid = NaN;
    try {
      pid = pidIn(path);
    } catch {}
    const young = (() => {
      try {
        return Date.now() - fs.statSync(path).mtimeMs < YOUNG_MS;
      } catch {
        return false; // gone: try again at once
      }
    })();
    const live = Number.isInteger(pid) ? maybeDaemon(pid, opts.holderIsPygmy) : young;
    if (!live) {
      const moved = `${path}.${process.pid}.stale`;
      try {
        fs.renameSync(path, moved);
        const got = pidIn(moved);
        if (Number.isInteger(got) && got !== pid && maybeDaemon(got, opts.holderIsPygmy)) {
          try {
            fs.linkSync(moved, path); // we moved a fresh live lock: put it back (EEXIST: a newer one holds the place)
          } catch {}
        }
        fs.rmSync(moved, { force: true });
      } catch {}
      continue;
    }
    if (Date.now() >= deadline) throw new Error(`another pygmy daemon is starting (start lock held by pid ${Number.isInteger(pid) ? pid : "?"}); try again`);
    await new Promise((ok) => setTimeout(ok, 25));
  }
}
