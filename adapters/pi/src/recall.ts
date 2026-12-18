// Recall over this chat and, read-only, over the chats of other repos (spec 6): the logic behind the zoom, date and chats tools.
import { basename, isAbsolute } from "node:path";
import { fromName } from "../../../packages/core/src/tree.ts";
import { viewLine } from "../../../packages/core/src/render.ts";
import { MAX_DEPTH, capLines, zoomTargets } from "../../../packages/core/src/zoom.ts";
import type { ChatReader } from "../../../packages/core/src/io/reader.ts";
import { repoKey, slugOf } from "../../../packages/core/src/io/repo.ts";
import type { Msg } from "../../../packages/core/src/io/store.ts";
import type { Session } from "./session.ts";

const PAGE_CHARS = 20000;
export const INACTIVE = "pygmy inactive: this process does not hold the chat lock (another process owns it, or pygmy is off); zoom and date are unavailable.";
export const active = (s: Session | undefined): Session | undefined => (s && s.store.held ? s : undefined);
const NEED_ID_N = "zoom needs id and n (or neither, with chat, for the top lines of that chat)";

/** What zoom reads: this chat (no name) or another one (named, and its messages are counted in errors). */
interface Src {
  name?: string;
  count: number;
  line(l: number, i: number): string;
  message(i: number): Msg | undefined;
}

function zoomOn(src: Src, id: number, n: number, page: number, depth: number): string {
  const node = fromName(id, n);
  const at = src.name ? ` in chat ${src.name} (${src.count} messages)` : "";
  if (!node) throw new Error(`zoom(${id}, ${n})${at}: n must be a power of 2 and id a multiple of n`);
  if (id + n > src.count) throw new Error(`zoom(${id}, ${n}): beyond ${src.name ? `chat ${src.name}` : "the chat"} (${src.count} messages)`);
  const [l, i] = node;
  if (l === 0) {
    const m = src.message(id);
    if (!m) throw new Error(`message ${id} not found${at}`);
    const pages = Math.max(1, Math.ceil(m.text.length / PAGE_CHARS));
    if (page < 1 || page > pages) throw new Error(`page ${page} out of range 1..${pages}${at}`);
    const body = m.text.slice((page - 1) * PAGE_CHARS, page * PAGE_CHARS);
    const next = `zoom(${id}, 1, page ${page + 1}${src.name ? `, chat "${src.name}"` : ""})`;
    return `message ${id} (${m.kind})${pages > 1 ? `, page ${page} of ${pages}; ${next} for the next` : ""}:\n${body}`;
  }
  return capLines(zoomTargets(l, i, depth).map(([ll, ii]) => src.line(ll, ii)));
}

export function zoom(s: Session, id: number, n: number, page = 1, depth = 1): string {
  return zoomOn({ count: s.tree.count, line: (l, i) => s.line(l, i), message: (i) => s.store.readMessage(i) }, id, n, page, depth);
}

/** The largest aligned nodes that tile 0..count-1, oldest first: 5450 = 4096 + 1024 + 256 + 64 + 8 + 2. */
export function topNodes(count: number): [number, number][] {
  const out: [number, number][] = [];
  let id = 0;
  for (let n = 2 ** Math.floor(Math.log2(Math.max(count, 1))); n >= 1 && count > 0; n /= 2)
    if (count & n) {
      out.push([id, n]);
      id += n;
    }
  return out;
}

const header = (r: ChatReader, slug: string): string => `chat ${slug}${r.importing(slug) ? " (import in progress, partial)" : ""}:\n`;

/** zoom into another chat; without id and n, its top lines. Read-only. */
export function zoomChat(r: ChatReader, slug: string, id?: number, n?: number, page = 1, depth = 1): string {
  const count = r.messages(slug).count;
  let tree: ReturnType<ChatReader["tree"]> | undefined;
  const src: Src = { name: slug, count, line: (l, i) => viewLine((tree ??= r.tree(slug)), l, i), message: (i) => r.readMessage(slug, i) };
  if (id === undefined && n === undefined) {
    if (count === 0) return header(r, slug) + "(empty chat)";
    return header(r, slug) + capLines(topNodes(count).map(([a, b]) => src.line(Math.log2(b), a / b)));
  }
  if (id === undefined || n === undefined) throw new Error(NEED_ID_N);
  return header(r, slug) + zoomOn(src, id, n, page, depth);
}

export function dateChat(r: ChatReader, slug: string, id: number): string {
  const m = r.readMessage(slug, id);
  if (!m) throw new Error(`message ${id} not found in chat ${slug} (${r.messages(slug).count} messages)`);
  return `${header(r, slug)}${m.date} (local: ${new Date(m.date).toString()})`;
}

/**
 * The chat a `chat` parameter names, or undefined for this chat. An exact slug, else a unique basename (the slug
 * without its 12 hex), else an absolute path of a repo or worktree. Anything else lists the available slugs.
 */
export function resolveChat(r: ChatReader, own: string | undefined, param: string): string | undefined {
  if (param === own) return undefined;
  const slugs = r.slugs();
  const avail = `available: ${slugs.join(", ") || "none"}`;
  let hit: string | undefined;
  if (slugs.includes(param)) hit = param;
  else {
    const named = slugs.filter((s) => s.replace(/-[0-9a-f]{12}$/, "") === param);
    if (named.length > 1) throw new Error(`ambiguous chat "${param}": ${named.join(", ")}; pass the full slug`);
    if (named.length === 1) hit = named[0];
    else if (isAbsolute(param)) {
      const slug = slugOf(repoKey(param));
      if (!slugs.includes(slug)) throw new Error(`no chat for ${param} (slug ${slug}); ${avail}`);
      hit = slug;
    } else throw new Error(`unknown chat "${param}"; ${avail}`);
  }
  return hit === own ? undefined : hit;
}

const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** One line per chat: slug, messages, first and last day (local), a live lock owner, and the own chat. */
export function chatsList(r: ChatReader, own: string | undefined): string {
  const lines = r.slugs().map((slug) => {
    const { count, times } = r.messages(slug);
    const known = times.filter((t) => Number.isFinite(t));
    const pid = r.lockPid(slug);
    return `${slug}: ${count} messages${known.length ? `, ${localDay(times.find((t) => Number.isFinite(t))!)} to ${localDay(known[known.length - 1])}` : ""}${r.importing(slug) ? ", import in progress (partial)" : ""}${pid ? `, live pid ${pid}` : ""}${slug === own ? " (this chat)" : ""}`;
  });
  return lines.join("\n") || "no chats";
}

type Result = { text: string; details?: Record<string, number | string> };
const ownSlug = (s: Session | undefined): string | undefined => (s ? basename(s.store.dir) : undefined);

export interface ZoomParams {
  chat?: string;
  id?: number;
  n?: number;
  page?: number;
  depth?: number;
}
/** `side`: the slug of the chat a read-only side session reads; without a writing session, "this chat" is read through the reader. */
export function runZoom(get: () => Session | undefined, r: ChatReader, p: ZoomParams, side?: string): Result {
  const s = get();
  const own = ownSlug(s) ?? side;
  let other = p.chat === undefined ? undefined : resolveChat(r, own, p.chat);
  if (other === undefined && !active(s) && side !== undefined) other = side;
  const page = p.page ?? 1;
  if (other !== undefined) {
    const text = zoomChat(r, other, p.id, p.n, page, p.depth ?? 1);
    const details = p.id === undefined ? { chat: other, id: 0, n: r.messages(other).count, top: 1 } : { chat: other, id: p.id, n: p.n!, page };
    return { text, details };
  }
  const a = active(s);
  if (!a) return { text: INACTIVE };
  if (p.id === undefined || p.n === undefined) throw new Error(NEED_ID_N);
  return { text: zoom(a, p.id, p.n, page, p.depth ?? 1), details: { id: p.id, n: p.n, page } }; // details: the log keeps only this pointer
}

export function runDate(get: () => Session | undefined, r: ChatReader, p: { chat?: string; id: number }, side?: string): Result {
  const s = get();
  const own = ownSlug(s) ?? side;
  let other = p.chat === undefined ? undefined : resolveChat(r, own, p.chat);
  if (other === undefined && !active(s) && side !== undefined) other = side;
  if (other !== undefined) return { text: dateChat(r, other, p.id), details: { chat: other, id: p.id } };
  const a = active(s);
  if (!a) return { text: INACTIVE };
  const m = a.store.readMessage(p.id);
  if (!m) throw new Error(`message ${p.id} not found`);
  return { text: `${m.date} (local: ${new Date(m.date).toString()})`, details: { id: p.id } };
}
