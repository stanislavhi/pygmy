// Rendering of view lines and <chat> blocks (spec 3).
import type { Tree } from "./tree.ts";
import { nameOf, span } from "./tree.ts";
import { dateRange } from "./dates.ts";
import { hiddenIds, idsSuffix } from "./ids.ts";
import { defuseTags } from "./nodes.ts";

export const PLACEHOLDER = "(not summarized yet: zoom it)";
export const LINES_PER_BLOCK = 4;

const flat = (s: string): string => s.replace(/\r?\n|\r/g, " ");
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

export const lineText = (id: number, n: number, text: string): string => `${id}+${n}|${flat(text)}`;

/** Date prefix "[Oct 3-8] " of a coarse line; one-message lines have none (the date tool exists). */
function datePrefix(tree: Tree, l: number, i: number): string {
  if (l === 0) return "";
  const first = i * span(l);
  const r = dateRange(tree.times[first], tree.times[Math.min(first + span(l), tree.count) - 1]);
  return r ? r + " " : "";
}

/** Render-time parts of a line: date prefix and the ids its text does not already hold. Not model-written text. */
function decor(tree: Tree, l: number, i: number): { pre: string; post: string } {
  const node = tree.get(l, i);
  if (!node) return { pre: "", post: "" };
  return { pre: datePrefix(tree, l, i), post: idsSuffix(hiddenIds(node.ids, node.text)) };
}

export function viewLine(tree: Tree, l: number, i: number): string {
  const { id, n } = nameOf(l, i);
  const d = decor(tree, l, i);
  return defuseTags(lineText(id, n, d.pre + (tree.get(l, i)?.text ?? PLACEHOLDER) + d.post));
}

/** Rendered size of a line including its newline; newline->space keeps byte counts equal. */
export function viewLineBytes(tree: Tree, l: number, i: number): number {
  const { id, n } = nameOf(l, i);
  const node = tree.get(l, i);
  const d = decor(tree, l, i);
  return bytes(`${id}+${n}|`) + bytes(d.pre) + (node ? node.size : bytes(PLACEHOLDER)) + bytes(d.post) + 1;
}

/** <chat> in blocks of 4 lines; the last block holds the remainder and </chat>. */
export function renderBlocks(lines: string[]): { blocks: string[]; whole: number } {
  const blocks: string[] = [];
  let whole = 0;
  for (let x = 0; x + LINES_PER_BLOCK <= lines.length; x += LINES_PER_BLOCK) {
    blocks.push((x === 0 ? "<chat>\n" : "") + lines.slice(x, x + LINES_PER_BLOCK).join("\n") + "\n");
    whole++;
  }
  const rest = lines.slice(whole * LINES_PER_BLOCK);
  blocks.push((whole === 0 ? "<chat>\n" : "") + rest.map((l) => l + "\n").join("") + "</chat>");
  return { blocks, whole };
}
