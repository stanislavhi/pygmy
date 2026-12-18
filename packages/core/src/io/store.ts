// Append-only logs, view files and the single-writer lock (spec 1).
import * as fs from "node:fs";
import { join } from "node:path";
import { ERR_CLASSES, type ErrClass } from "../retry.ts";
import type { Metric } from "../metrics.ts";

export type Kind = "user" | "pygmy" | "tool" | "echo" | "work" | "note";
export interface Msg {
  i: number;
  kind: Kind;
  text: string;
  size: number;
  date: string;
}
export interface NodeRec {
  l: number;
  i: number;
  text: string;
  size: number;
  ids?: string[]; // absent in chats written before identifiers were kept
}
interface Loc {
  file: string;
  off: number;
  len: number;
}

const ls = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort() : []);

export interface ErrorRec {
  at: string;
  job: "leaf" | "merge";
  l: number;
  i: number;
  try: number;
  cls: ErrClass; // fixed vocabulary: no provider text and no chat content is ever stored
  status?: number;
  type?: string;
  fallback?: true; // the node was built by the deterministic auto-clip
  parked?: true; // the job gave up on rate limits
  paused?: true; // the compactor paused (provider switch or quota)
  stop?: string; // empty replies: the provider's stopReason
  out?: number; // empty replies: output tokens (thinking included)
}
/** errors.jsonl is rotated to errors.1.jsonl when it would pass this size. */
export const ERRORS_MAX_BYTES = 1_000_000;
const ERRORS_TAIL_BYTES = 64 * 1024;
/** metrics.jsonl rotates like errors.jsonl. */
export const METRICS_MAX_BYTES = 1_000_000;
const METRICS_TAIL_BYTES = 256 * 1024;

/** Slugs and pids of OTHER chats under `root` whose lock holds a live pid (read only). */
export function otherLiveChats(root: string, ownDir: string): { slug: string; pid: number }[] {
  const out: { slug: string; pid: number }[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const slug of names) {
    if (join(root, slug) === ownDir) continue;
    try {
      const pid = Number.parseInt(fs.readFileSync(join(root, slug, "lock"), "utf8"), 10);
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) out.push({ slug, pid });
    } catch {}
  }
  return out;
}

/** Pid of another live process holding the lock of chat dir `dir`, without taking or changing anything. */
export function liveLockPid(dir: string): number | undefined {
  try {
    const pid = Number.parseInt(fs.readFileSync(join(dir, "lock"), "utf8"), 10);
    return Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

export const IMPORT_MARKER = "import-in-progress";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** mkdir -p with mode 0700, also on an existing dir. */
function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  fs.chmodSync(dir, DIR_MODE);
}

/** Keep only complete lines: a torn last line (crash mid-append) is cut so later appends cannot join it. */
function truncateTorn(path: string, buf: Buffer, notices: string[]): Buffer {
  if (buf.length === 0 || buf[buf.length - 1] === 10) return buf;
  const keep = buf.lastIndexOf(10) + 1;
  fs.truncateSync(path, keep);
  notices.push(`pygmy: cut a torn last line (${buf.length - keep} bytes) from ${path}`);
  return buf.subarray(0, keep);
}

export class Store {
  dir: string;
  kinds: Kind[] = [];
  sizes: number[] = [];
  times: number[] = []; // message timestamps (ms), for the date prefix of coarse lines
  notices: string[] = []; // things the owner should tell the user
  private loc: Loc[] = [];
  private locked = false;
  private errBytes: number | undefined;
  private metBytes: number | undefined;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** True while this instance holds the lock. */
  get held(): boolean {
    return this.locked;
  }

  /**
   * "ok", or the pid of a live owner (also this process, when another instance holds it).
   * The lock file is created atomically with its content (write a temp file, then link it into place).
   * A lock of a dead pid is taken over by renaming it away (only one racer wins the rename), re-checking
   * what was moved, and putting a live lock back if the wrong one was taken.
   */
  acquire(): "ok" | number {
    ensureDir(this.dir);
    const path = join(this.dir, "lock");
    const uniq = `${process.pid}.${Math.random().toString(36).slice(2)}`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const tmp = `${path}.${uniq}`;
      fs.writeFileSync(tmp, String(process.pid), { mode: FILE_MODE });
      try {
        fs.linkSync(tmp, path);
        this.locked = true;
        return "ok";
      } catch (e: any) {
        if (e.code !== "EEXIST") throw e;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      let text: string;
      try {
        text = fs.readFileSync(path, "utf8");
      } catch (e: any) {
        if (e.code === "ENOENT") continue; // released meanwhile
        throw e;
      }
      const pid = Number.parseInt(text, 10);
      if (pid === process.pid) return this.locked ? "ok" : pid;
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return pid;
      const stale = `${path}.stale.${uniq}`;
      try {
        fs.renameSync(path, stale);
      } catch (e: any) {
        if (e.code === "ENOENT") continue; // someone else took it over
        throw e;
      }
      if (fs.readFileSync(stale, "utf8") !== text) {
        try {
          fs.linkSync(stale, path); // we moved a fresh lock: put it back (fails if a newer one exists)
        } catch {}
      }
      fs.rmSync(stale, { force: true });
    }
    throw new Error("could not take the pygmy lock");
  }

  release(): void {
    if (!this.locked) return;
    this.locked = false;
    fs.rmSync(join(this.dir, "lock"), { force: true });
  }

  /** Throws while a /pygmy import-all --reset has not finished: the chat on disk is incomplete. */
  checkImportDone(): void {
    if (fs.existsSync(join(this.dir, IMPORT_MARKER)))
      throw new Error(`an earlier /pygmy import-all --reset did not finish, so the chat in ${this.dir} is incomplete; pygmy stays off. Delete that directory to start a new chat (then /pygmy on and /pygmy import-all --reset again)`);
  }

  /** Empty the chat but keep the lock. The marker goes first and is removed last: a crash in between leaves the chat refused. */
  beginReset(): void {
    fs.writeFileSync(join(this.dir, IMPORT_MARKER), new Date().toISOString(), { mode: FILE_MODE });
    for (const n of ["main", "tree"]) fs.rmSync(join(this.dir, n), { recursive: true, force: true });
    for (const n of ["view.json", "compaction-view.json", "sessions.json", "pins.json", "errors.jsonl", "errors.1.jsonl", "metrics.jsonl", "metrics.1.jsonl"]) fs.rmSync(join(this.dir, n), { force: true });
    this.kinds = [];
    this.sizes = [];
    this.times = [];
    this.loc = [];
    this.errBytes = undefined;
    this.metBytes = undefined;
  }

  endReset(): void {
    fs.rmSync(join(this.dir, IMPORT_MARKER), { force: true });
  }

  /** Index every logged message (byte offsets); returns the count. */
  loadMessages(): number {
    const dir = join(this.dir, "main");
    if (fs.existsSync(dir)) fs.chmodSync(dir, DIR_MODE);
    for (const file of ls(dir)) {
      const path = join(dir, file);
      fs.chmodSync(path, FILE_MODE);
      const buf = truncateTorn(path, fs.readFileSync(path), this.notices);
      let off = 0;
      let n = 0;
      while (off < buf.length) {
        const end = buf.indexOf(10, off);
        n++;
        let m: Msg;
        try {
          m = JSON.parse(buf.subarray(off, end).toString("utf8")) as Msg;
          if (!Number.isInteger(m.i) || m.i < 0) throw new Error("bad message id");
        } catch (e: any) {
          throw new Error(`pygmy: corrupt log ${path} line ${n}: ${e?.message ?? e}`);
        }
        this.loc[m.i] = { file, off, len: end - off };
        this.kinds[m.i] = m.kind;
        this.sizes[m.i] = m.size;
        this.times[m.i] = Date.parse(m.date);
        off = end + 1;
      }
    }
    return this.loc.length;
  }

  loadTree(): NodeRec[] {
    const out: NodeRec[] = [];
    const dir = join(this.dir, "tree");
    if (fs.existsSync(dir)) fs.chmodSync(dir, DIR_MODE);
    for (const file of ls(dir)) {
      const path = join(dir, file);
      fs.chmodSync(path, FILE_MODE);
      const text = truncateTorn(path, fs.readFileSync(path), this.notices).toString("utf8");
      text.split("\n").forEach((line, n) => {
        if (!line) return;
        try {
          out.push(JSON.parse(line));
        } catch (e: any) {
          // a node is derived data: skip it, it is rebuilt
          this.notices.push(`pygmy: skipped corrupt node line ${path}:${n + 1}: ${e?.message ?? e}`);
        }
      });
    }
    return out;
  }

  /** `at`: the original time of an imported message. */
  appendMessage(kind: Kind, text: string, at?: number): Msg {
    const date = new Date(at !== undefined && Number.isFinite(at) ? at : Date.now()).toISOString();
    const i = this.loc.length;
    const msg: Msg = { i, kind, text, size: Buffer.byteLength(text, "utf8"), date };
    const file = `${date.slice(0, 10)}.jsonl`;
    const line = JSON.stringify(msg) + "\n";
    const dir = join(this.dir, "main");
    ensureDir(dir);
    const path = join(dir, file);
    const off = fs.existsSync(path) ? fs.statSync(path).size : 0;
    fs.appendFileSync(path, line, { mode: FILE_MODE }); // sync: flushed per write
    this.loc[i] = { file, off, len: Buffer.byteLength(line) - 1 };
    this.kinds[i] = kind;
    this.sizes[i] = msg.size;
    this.times[i] = Date.parse(date);
    return msg;
  }

  readMessage(i: number): Msg | undefined {
    const at = this.loc[i];
    if (!at) return undefined;
    const fd = fs.openSync(join(this.dir, "main", at.file), "r");
    try {
      const buf = Buffer.alloc(at.len);
      fs.readSync(fd, buf, 0, at.len, at.off);
      return JSON.parse(buf.toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  }

  appendError(rec: ErrorRec): void {
    const clean: ErrorRec = {
      at: String(rec.at).slice(0, 40),
      job: rec.job === "merge" ? "merge" : "leaf",
      l: Number(rec.l) || 0,
      i: Number(rec.i) || 0,
      try: Number(rec.try) || 0,
      cls: ERR_CLASSES.includes(rec.cls) ? rec.cls : "other",
      ...(Number.isInteger(rec.status) && { status: rec.status }),
      ...(typeof rec.type === "string" && /^[a-z_]{1,40}$/.test(rec.type) && { type: rec.type }),
      ...(rec.fallback && { fallback: true as const }),
      ...(rec.parked && { parked: true as const }),
      ...(rec.paused && { paused: true as const }),
      ...(typeof rec.stop === "string" && /^[a-zA-Z_]{1,20}$/.test(rec.stop) && { stop: rec.stop }),
      ...(Number.isInteger(rec.out) && { out: rec.out }),
    };
    const path = join(this.dir, "errors.jsonl");
    const line = JSON.stringify(clean) + "\n";
    if (this.errBytes === undefined) this.errBytes = fs.existsSync(path) ? fs.statSync(path).size : 0;
    if (this.errBytes > 0 && this.errBytes + line.length > ERRORS_MAX_BYTES) {
      fs.renameSync(path, join(this.dir, "errors.1.jsonl")); // keeps one older file
      this.errBytes = 0;
    }
    fs.appendFileSync(path, line, { mode: FILE_MODE });
    this.errBytes += line.length;
  }

  /** Counts per job kind and the last `n` records, from the last 64 KB of errors.jsonl only. */
  readErrors(n = 3): { total: number; leaf: number; merge: number; last: ErrorRec[] } {
    const out = { total: 0, leaf: 0, merge: 0, last: [] as ErrorRec[] };
    let text = "";
    try {
      const fd = fs.openSync(join(this.dir, "errors.jsonl"), "r");
      try {
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, ERRORS_TAIL_BYTES);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        text = buf.toString("utf8");
        if (size > len) text = text.slice(text.indexOf("\n") + 1); // drop the cut first line
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return out;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const r = JSON.parse(line) as ErrorRec;
        out.total++;
        if (r.job === "leaf" || r.job === "merge") out[r.job]++;
        out.last.push(r);
        if (out.last.length > n) out.last.shift();
      } catch {}
    }
    return out;
  }

  /** One record per model call and per main turn; numbers and fixed words only, never chat text. */
  appendMetric(rec: Metric): void {
    const path = join(this.dir, "metrics.jsonl");
    const line = JSON.stringify(rec) + "\n";
    if (this.metBytes === undefined) this.metBytes = fs.existsSync(path) ? fs.statSync(path).size : 0;
    if (this.metBytes > 0 && this.metBytes + line.length > METRICS_MAX_BYTES) {
      fs.renameSync(path, join(this.dir, "metrics.1.jsonl"));
      this.metBytes = 0;
    }
    fs.appendFileSync(path, line, { mode: FILE_MODE });
    this.metBytes += line.length;
  }

  /** Records from the last 256 KB of metrics.jsonl, oldest first. */
  readMetrics(): Metric[] {
    const out: Metric[] = [];
    let text = "";
    try {
      const fd = fs.openSync(join(this.dir, "metrics.jsonl"), "r");
      try {
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, METRICS_TAIL_BYTES);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        text = buf.toString("utf8");
        if (size > len) text = text.slice(text.indexOf("\n") + 1);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return out;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return out;
  }

  appendNode(rec: NodeRec): void {
    const dir = join(this.dir, "tree");
    ensureDir(dir);
    fs.appendFileSync(join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify(rec) + "\n", { mode: FILE_MODE });
  }

  readJson<T>(name: string): T | undefined {
    try {
      return JSON.parse(fs.readFileSync(join(this.dir, name), "utf8"));
    } catch {
      return undefined;
    }
  }

  /** Like readJson, but tells a missing file from a corrupt one. */
  readJsonStrict<T>(name: string): { state: "ok"; value: T } | { state: "missing" } | { state: "corrupt"; error: string } {
    let text: string;
    try {
      text = fs.readFileSync(join(this.dir, name), "utf8");
    } catch (e: any) {
      return e.code === "ENOENT" ? { state: "missing" } : { state: "corrupt", error: String(e?.message ?? e) };
    }
    try {
      return { state: "ok", value: JSON.parse(text) };
    } catch (e: any) {
      return { state: "corrupt", error: String(e?.message ?? e) };
    }
  }

  writeJson(name: string, value: unknown): void {
    const tmp = join(this.dir, `${name}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: FILE_MODE });
    fs.renameSync(tmp, join(this.dir, name)); // atomic: a crash never leaves half a view
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
}
