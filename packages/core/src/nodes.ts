// Pure helpers for node text: short-node kind format, byte clipping, auto-clipped fallback (spec 2).
import { LIMIT } from "./prompt.ts";

export const AUTO_CLIPPED = " (auto-clipped)";
export const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/** Longest prefix of `s` within `max` bytes, never splitting a character. */
export function headBytes(s: string, max: number): string {
  if (bytes(s) <= max) return s;
  return Buffer.from(s, "utf8").subarray(0, Math.max(0, max)).toString("utf8").replace(/\uFFFD+$/, "");
}

/** Longest suffix of `s` within `max` bytes, never splitting a character. */
export function tailBytes(s: string, max: number): string {
  const b = Buffer.from(s, "utf8");
  if (b.length <= max) return s;
  return b.subarray(b.length - Math.max(0, max)).toString("utf8").replace(/^\uFFFD+/, "");
}

/** Leaf node text of a short message: "kind: text". */
export const leafText = (kind: string, text: string): string => `${kind}: ${text}`;

/** Fallback leaf node: kind + head of the message, in at most LIMIT bytes, marked "(auto-clipped)". */
export function autoClip(kind: string, text: string): string {
  const prefix = `${kind}: `;
  const room = LIMIT - bytes(prefix) - bytes(AUTO_CLIPPED);
  return prefix + headBytes(text, room) + AUTO_CLIPPED;
}

/** Head + tail of `text` in about `max` bytes (plus the marker); the marker says what was cut. */
export function clipHeadTail(text: string, max: number, marker: string): string {
  if (bytes(text) <= max) return text;
  const half = max >> 1;
  return headBytes(text, half) + `\n${marker}\n` + tailBytes(text, half);
}

/** Fallback merge node: both lines joined, in at most LIMIT bytes, marked "(auto-clipped)" when cut. */
export function autoClipMerge(a: string, b: string): string {
  const joined = `${a}\n${b}`;
  return bytes(joined) <= LIMIT ? joined : headBytes(joined, LIMIT - bytes(AUTO_CLIPPED)) + AUTO_CLIPPED;
}

/** Structure tags inside chat text, defused with same-size characters so byte counts hold: no text can close or fake a section. */
export const defuseTags = (s: string): string => s.replace(/<(\/?)(chat|recent|pinned|docs-map)>/g, "($1$2)");
