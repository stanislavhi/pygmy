// Read-only side session: a second pi in a repo whose chat another live process holds. It never takes the lock and
// never writes to the chat. It sends pi's own messages as they are, plus a snapshot of the chat taken at session
// start (the owner's view, coarse lines for what follows it, and the pins) in the system prompt.
import * as fs from "node:fs";
import { basename, join } from "node:path";
import type { ChatReader } from "../../../packages/core/src/io/reader.ts";
import { cleanPins, pinLine, renderPinned } from "../../../packages/core/src/pins.ts";
import { viewLine } from "../../../packages/core/src/render.ts";
import { span, type Tree } from "../../../packages/core/src/tree.ts";
import { validViewState } from "../../../packages/core/src/view.ts";
import { nowLine } from "../../../packages/core/src/dates.ts";
import { topNodes } from "./recall.ts";

/** Above this the snapshot falls back to the coarsest lines of the whole chat. */
export const SNAPSHOT_MAX_BYTES = 256 * 1024;

export const READ_ONLY_NOTE =
  "This session is read-only. Another session holds this chat and keeps writing it. Below is a snapshot of it taken when this session started: " +
  "the <chat> lines and <pinned>, without <recent>. zoom and date read the chat as it is now, chats lists all chats; pin and unpin are " +
  "unavailable, and this session's messages are not added to the chat. Your own conversation in this session is the messages after this prompt.";

export interface Snapshot {
  /** The text appended to the system prompt: note, header, <chat>, <pinned>. */
  text: string;
  count: number;
  /** Lines in <chat>, and whether the owner's view was used (false: coarsest lines of the whole chat). */
  lines: number;
  fromView: boolean;
  taken: number;
}

/** Tiles from..to-1 with aligned nodes, largest built one first at each position; a message without a built leaf gets its placeholder line. */
export function tileBuilt(tree: Tree, from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  let p = from;
  while (p < to) {
    let l = 0;
    for (let k = Math.floor(Math.log2(to - p)); k > 0; k--) {
      const n = span(k);
      if (p % n === 0 && p + n <= to && tree.isBuilt(k, p / n)) {
        l = k;
        break;
      }
    }
    out.push([l, p / span(l)]);
    p += span(l);
  }
  return out;
}

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** The snapshot of chat `slug`, read-only. */
export function takeSnapshot(reader: ChatReader, slug: string, now = new Date()): Snapshot {
  const dir = join(reader.root, slug);
  const count = reader.messages(slug).count;
  const tree = reader.tree(slug);
  const state = (readJson(join(dir, "view.json")) as any)?.view; // the owner saves { view, curTurn, ... }
  const valid = validViewState(state, count);
  let nodes: [number, number][] = [...(valid ? state.lines : []), ...tileBuilt(tree, valid ? state.end : 0, count)];
  const pins = cleanPins(readJson(join(dir, "pins.json")), count)
    .map((id) => {
      const m = reader.readMessage(slug, id);
      return m ? pinLine(id, m.kind, m.text) : undefined;
    })
    .filter((x): x is string => x !== undefined);
  const render = (ns: [number, number][]) =>
    `${READ_ONLY_NOTE}\n\nsnapshot of chat ${slug}: ${count} messages, ${nowLine(now.getTime()).replace(/^now: /, "taken ")}\n` +
    `<chat>\n${ns.map(([l, i]) => viewLine(tree, l, i) + "\n").join("")}</chat>\n${renderPinned(pins)}`;
  let text = render(nodes);
  let fromView = true;
  if (Buffer.byteLength(text, "utf8") > SNAPSHOT_MAX_BYTES) {
    nodes = topNodes(count).map(([id, n]) => [Math.log2(n), id / n] as [number, number]);
    text = render(nodes);
    fromView = false;
  }
  return { text, count, lines: nodes.length, fromView, taken: now.getTime() };
}

/** One side session: the chat it reads, its owner, and the snapshot it sends. */
export class SideSession {
  readonly key: string;
  readonly slug: string;
  readonly snapshot: Snapshot;
  private reader: ChatReader;
  /** True when --pygmy-read asked for it; false when the chat was held. */
  readonly forced: boolean;

  constructor(reader: ChatReader, key: string, dir: string, forced: boolean, now = new Date()) {
    this.reader = reader;
    this.key = key;
    this.slug = basename(dir);
    this.forced = forced;
    this.snapshot = takeSnapshot(reader, this.slug, now);
  }

  /** Pid of the live process that holds the chat, if any. */
  owner(): number | undefined {
    return this.reader.lockPid(this.slug);
  }

  describe(): string {
    const pid = this.owner();
    const kb = Math.round(Buffer.byteLength(this.snapshot.text, "utf8") / 1024);
    return [
      `pygmy chat: ${this.key} (read-only side session${this.forced ? ", --pygmy-read" : ""})`,
      pid !== undefined ? `held by pid ${pid}` : "no live owner: /pygmy on takes the chat",
      `snapshot: ${this.snapshot.count} messages, ${this.snapshot.lines} lines, ${kb} KB, ${this.snapshot.fromView ? "the owner's view" : "coarsest lines (the view was too large)"}, taken ${new Date(this.snapshot.taken).toISOString()}`,
      "zoom, date and chats read the chat as it is now; pin and unpin are unavailable; nothing is logged",
    ].join("\n");
  }
}
