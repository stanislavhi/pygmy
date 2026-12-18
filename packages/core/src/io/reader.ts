// Read-only reader of any chat under a root (pi adapter: ~/.pi/agent/pygmy). Unlike Store it never writes, truncates,
// chmods, locks or creates anything: on a chat another process owns, a torn last line is an append in progress.
import * as fs from "node:fs";
import { join } from "node:path";
import { Tree } from "../tree.ts";
import { IMPORT_MARKER, type Msg, type NodeRec } from "./store.ts";

interface Loc {
  file: string;
  off: number;
  len: number;
}
interface Msgs {
  sig: string;
  count: number;
  times: number[];
  loc: Loc[];
}
// Messages of a chat are small (offsets and times); a tree holds every summary, so fewer are kept.
const MAX_MSGS = 64;
const MAX_TREES = 4;

const names = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
};
/** File names, sizes, mtimes and inodes of a chat's main/ or tree/: changes whenever the owner appends or rewrites. */
const sigOf = (dir: string): string =>
  names(dir)
    .map((f) => {
      try {
        const st = fs.statSync(join(dir, f));
        return `${f}:${st.size}:${st.mtimeMs}:${st.ino}`;
      } catch {
        return `${f}:-`;
      }
    })
    .join(",");

/** Complete lines of a file as [offset, end) pairs; a last line without "\n" is not one yet. */
function* completeLines(buf: Buffer): Generator<[number, number]> {
  let off = 0;
  for (let end = buf.indexOf(10, off); end >= 0; end = buf.indexOf(10, off)) {
    yield [off, end];
    off = end + 1;
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};

export class ChatReader {
  readonly root: string;
  /** Number of times a chat was read from disk (the cache did not hold). */
  loads = 0;
  private msgs = new Map<string, Msgs>();
  private trees = new Map<string, { sig: string; tree: Tree }>();

  constructor(root: string) {
    this.root = root;
  }

  /** Slugs of the chat folders under the root, sorted. */
  slugs(): string[] {
    try {
      return fs.readdirSync(this.root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch {
      return [];
    }
  }

  /** Pid in the chat's lock when that process is alive (also this one), else undefined. */
  lockPid(slug: string): number | undefined {
    try {
      const pid = Number.parseInt(fs.readFileSync(join(this.root, slug, "lock"), "utf8"), 10);
      return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  /** The owner is rebuilding this chat (`/pygmy import-all --reset`): what it holds is partial. */
  importing(slug: string): boolean {
    return fs.existsSync(join(this.root, slug, IMPORT_MARKER));
  }

  messages(slug: string): Msgs {
    const dir = join(this.root, slug, "main");
    const sig = sigOf(dir);
    const hit = this.msgs.get(slug);
    if (hit?.sig === sig) return hit;
    this.loads++;
    const loc: Loc[] = [];
    const times: number[] = [];
    for (const file of names(dir)) {
      let buf: Buffer;
      try {
        buf = fs.readFileSync(join(dir, file));
      } catch {
        continue;
      }
      for (const [off, end] of completeLines(buf)) {
        try {
          const m = JSON.parse(buf.subarray(off, end).toString("utf8")) as Msg;
          if (!Number.isInteger(m.i) || m.i < 0) continue;
          loc[m.i] = { file, off, len: end - off };
          times[m.i] = Date.parse(m.date);
        } catch {} // skipped in memory only
      }
    }
    const got = { sig, count: loc.length, times, loc };
    this.keep(this.msgs, slug, got, MAX_MSGS);
    return got;
  }

  tree(slug: string): Tree {
    const m = this.messages(slug);
    const sig = `${m.sig}|${sigOf(join(this.root, slug, "tree"))}`;
    const hit = this.trees.get(slug);
    if (hit?.sig === sig) return hit.tree;
    this.loads++;
    const recs: NodeRec[] = [];
    const dir = join(this.root, slug, "tree");
    for (const file of names(dir)) {
      let buf: Buffer;
      try {
        buf = fs.readFileSync(join(dir, file));
      } catch {
        continue;
      }
      for (const [off, end] of completeLines(buf)) {
        if (end === off) continue;
        try {
          recs.push(JSON.parse(buf.subarray(off, end).toString("utf8")));
        } catch {} // a node is derived data: skipped in memory, the owner rebuilds it
      }
    }
    const tree = Tree.restore(m.count, recs);
    tree.times = m.times;
    this.keep(this.trees, slug, { sig, tree }, MAX_TREES);
    return tree;
  }

  readMessage(slug: string, i: number): Msg | undefined {
    const at = this.messages(slug).loc[i];
    if (!at) return undefined;
    try {
      const fd = fs.openSync(join(this.root, slug, "main", at.file), "r");
      try {
        const buf = Buffer.alloc(at.len);
        fs.readSync(fd, buf, 0, at.len, at.off);
        const m = JSON.parse(buf.toString("utf8")) as Msg;
        return m.i === i ? m : undefined; // a rewrite the signature missed moves another message to this offset
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return undefined;
    }
  }

  private keep<T>(map: Map<string, T>, slug: string, v: T, cap: number): void {
    map.delete(slug);
    map.set(slug, v);
    if (map.size > cap) map.delete(map.keys().next().value!);
  }
}
