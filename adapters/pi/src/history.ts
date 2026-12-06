// import-all helpers: find this repo's past pi sessions and read each one's active branch, streaming.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { basename, join, sep } from "node:path";
import { createInterface } from "node:readline";
import { repoKey } from "../../../packages/core/src/io/repo.ts";

/** How pi names a session dir: leading separator dropped, `/`, `\` and `:` become `-`, wrapped in `--`. */
export const encodeCwd = (p: string): string => `--${p.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;

/** Entry ids on the active branch: from the leaf (the last entry of the file, as pi reads it) up to the root. */
export function branchIds(links: Iterable<[string, string | null]>): Set<string> {
  const parent = new Map<string, string | null>();
  let leaf: string | undefined;
  for (const [id, p] of links) {
    parent.set(id, p);
    leaf = id;
  }
  const out = new Set<string>();
  for (let cur = leaf; cur !== undefined && cur !== null && !out.has(cur) && parent.has(cur); cur = parent.get(cur) ?? undefined) out.add(cur);
  return out;
}

/** Active branch of an entry list (header excluded), in file order. Entries without ids (v1 files) are one line. */
export function activeBranch(entries: any[]): any[] {
  if (entries.some((e) => typeof e?.id !== "string")) return entries;
  const ids = branchIds(entries.map((e) => [e.id, e.parentId ?? null] as [string, string | null]));
  return entries.filter((e) => ids.has(e.id));
}

async function* lines(file: string): AsyncGenerator<any> {
  const rl = createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line) continue;
      try {
        yield JSON.parse(line);
      } catch {} // a torn line: pi itself skips it
    }
  } finally {
    rl.close();
  }
}

export interface Header {
  id: string;
  ts: number;
  cwd?: string;
}

export async function readHeader(file: string): Promise<Header | undefined> {
  for await (const h of lines(file)) {
    const ts = Date.parse(h?.timestamp);
    return h?.type === "session" && typeof h.id === "string" && Number.isFinite(ts) ? { id: h.id, ts, cwd: typeof h.cwd === "string" ? h.cwd : undefined } : undefined;
  }
}

/** Two passes over the file; only ids and the one branch are held in memory. */
export async function readBranch(file: string): Promise<any[]> {
  const links: [string, string | null][] = [];
  let linear = false;
  for await (const e of lines(file)) {
    if (e?.type === "session") continue;
    if (typeof e?.id !== "string") linear = true;
    else links.push([e.id, e.parentId ?? null]);
  }
  const ids = linear ? undefined : branchIds(links);
  const out: any[] = [];
  for await (const e of lines(file)) if (e?.type !== "session" && (!ids || ids.has(e?.id))) out.push(e);
  return out;
}

export interface Candidate extends Header {
  file: string;
  dirName: string;
}
export type Skip = { file: string; reason: "other-repo" | "unresolved" | "no-header"; cwd?: string; dirName?: string };

const under = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * Worktree name shown in session markers and the dry run: "main checkout", else the basename of the innermost
 * git worktree of `key` that holds `cwd` (whole-segment match), else the basename of `cwd`.
 */
export function worktreeName(cwd: string | undefined, key: string, worktrees: string[] = []): string {
  if (!cwd) return "unknown";
  if (under(cwd, key)) return "main checkout";
  const root = worktrees.filter((r) => r !== key && under(cwd, r)).sort((a, b) => b.length - a.length)[0];
  return root ? basename(root) : basename(cwd) || cwd;
}

/** `git rev-parse` result when the cwd is a live checkout; else the worktree name (the branch usually equals the ticket); else "unknown". */
export function branchFor(name: string, gitBranch: string | undefined): string {
  return gitBranch || (name === "main checkout" || name === "unknown" ? "unknown" : name);
}

const p2 = (n: number) => String(n).padStart(2, "0");
/** Local time, as the user sees dates in pi. */
export const fmtMinute = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};

export const markerText = (name: string, branch: string, ts: number): string => `session start: ${name}, branch ${branch}, ${fmtMinute(ts)}`;

/** Marker for a session; runs git only when the cwd exists. */
export function sessionMarker(cwd: string | undefined, ts: number, key: string, worktrees: string[] = []): string {
  const name = worktreeName(cwd, key, worktrees);
  let git: string | undefined;
  // HEAD tells the branch only for a recent session; older ones may have run on another branch, and a wrong label is worse than "unknown"
  if (cwd && fs.existsSync(cwd) && Date.now() - ts < 24 * 3600 * 1000) {
    try {
      git = execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
    } catch {}
  }
  return markerText(name, branchFor(name, git), ts);
}

/** Skipped sessions that look like they belong to this repo (repo basename in cwd or session dir name): worth a user check. */
export const suggestsRepo = (s: Skip, key: string): boolean => {
  const needle = basename(key).toLowerCase();
  return !!needle && [s.cwd, s.dirName].some((v) => v?.toLowerCase().includes(needle));
};

/** Dry-run text: one line per included session, then the skipped sessions that look related. */
export function dryRunLines(sources: { ts: number; cwd?: string; messages: number }[], skipped: Skip[], key: string, worktrees: string[] = []): string {
  const inc = sources.map((s) => `  ${fmtMinute(s.ts)}  ${worktreeName(s.cwd, key, worktrees)}  ${s.messages} messages`);
  const rel = skipped.filter((s) => suggestsRepo(s, key)).map((s) => `  ${s.cwd ?? s.dirName}  (${s.reason})  ${basename(s.file)}`);
  return [`included:`, ...inc, ...(rel.length ? ["skipped, name looks related:", ...rel] : [])].join("\n");
}

/**
 * Sessions of the chat `key`. A cwd that exists decides by repoKey. A cwd that is gone (deleted worktree) belongs
 * when it lies in a known worktree path of the repo, or when the session dir is the encoding of such a path.
 */
export function selectSessions(cands: Candidate[], key: string, worktrees: string[], exists: (p: string) => boolean, keyOf: (p: string) => string): { chosen: Candidate[]; skipped: Skip[] } {
  const roots = [key, ...worktrees];
  const chosen: Candidate[] = [];
  const skipped: Skip[] = [];
  for (const c of cands) {
    const info = { file: c.file, cwd: c.cwd, dirName: c.dirName };
    if (c.cwd && exists(c.cwd)) {
      if (keyOf(c.cwd) === key) chosen.push(c);
      else skipped.push({ ...info, reason: "other-repo" });
    } else if (roots.some((r) => (c.cwd && under(c.cwd, r)) || c.dirName === encodeCwd(r))) chosen.push(c);
    else skipped.push({ ...info, reason: "unresolved" });
  }
  return { chosen: orderSessions(chosen), skipped };
}

/** Chronological by header timestamp; file name breaks ties. */
export const orderSessions = <T extends { ts: number; file: string }>(xs: T[]): T[] => [...xs].sort((a, b) => a.ts - b.ts || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

export function parseWorktrees(porcelain: string): string[] {
  return porcelain.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9).trim());
}

/** Includes prunable (deleted) worktrees; empty when `key` is not a git checkout. */
export function listWorktrees(key: string): string[] {
  try {
    return parseWorktrees(execFileSync("git", ["-C", key, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return [];
  }
}

export async function discover(root: string, key: string, exceptId?: string): Promise<{ chosen: Candidate[]; skipped: Skip[]; worktrees: string[] }> {
  const cands: Candidate[] = [];
  const skipped: Skip[] = [];
  for (const dirName of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = join(root, dirName);
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = join(dir, f);
      let h: Header | undefined;
      try {
        h = await readHeader(file);
      } catch {}
      if (!h) skipped.push({ file, reason: "no-header" });
      else if (h.id !== exceptId) cands.push({ ...h, file, dirName });
    }
  }
  const keys = new Map<string, string>();
  const keyOf = (p: string) => keys.get(p) ?? (keys.set(p, repoKey(p)), keys.get(p)!);
  const worktrees = listWorktrees(key);
  const r = selectSessions(cands, key, worktrees, (p) => fs.existsSync(p), keyOf);
  return { chosen: r.chosen, skipped: [...skipped, ...r.skipped], worktrees };
}
