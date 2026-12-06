// Pinned messages (R6): caps and checks, no I/O.
import { bytes, defuseTags, headBytes } from "./nodes.ts";
export const MAX_PINS = 20;
export const MAX_PIN_BYTES = 8 * 1024;

/** Longest opening of a pinned message shown verbatim. */
export const PIN_CLIP = 512;

/** Pin line from the message alone, so it never changes after pinning (no node text, ids or dates). */
export function pinLine(id: number, kind: string, text: string): string {
  const cut = bytes(text) > PIN_CLIP;
  return `${id} ${kind}: ${headBytes(text, PIN_CLIP).replace(/\r?\n|\r/g, " ")}${cut ? ` … (zoom ${id} 1)` : ""}`;
}

/** Next pin list after pinning `id`, or the reason it is refused. `sectionBytes(ids)` is the exact size of the rendered <pinned> section. */
export function addPin(pins: readonly number[], id: number, count: number, sectionBytes: (ids: number[]) => number): { pins: number[] } | { error: string } {
  if (!Number.isInteger(id) || id < 0 || id >= count) return { error: `message ${id} does not exist (the chat has ${count} messages)` };
  if (pins.includes(id)) return { error: `message ${id} is already pinned` };
  if (pins.length >= MAX_PINS) return { error: `refused: ${MAX_PINS} messages are pinned already; unpin one first` };
  const next = [...pins, id].sort((a, b) => a - b);
  const size = sectionBytes(next);
  if (size > MAX_PIN_BYTES) return { error: `refused: pins would take ${size} bytes, over the ${MAX_PIN_BYTES}-byte limit; unpin one first` };
  return { pins: next };
}

export function removePin(pins: readonly number[], id: number): { pins: number[] } | { error: string } {
  return pins.includes(id) ? { pins: pins.filter((p) => p !== id) } : { error: `message ${id} is not pinned` };
}

/** Pins as read from disk: a sorted list of unique valid ids. */
export function cleanPins(v: unknown, count: number): number[] {
  const a = Array.isArray((v as any)?.pins) ? (v as any).pins : [];
  return [...new Set<number>(a.filter((x: unknown): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) < count))].sort((x, y) => x - y).slice(0, MAX_PINS);
}

/** The <pinned> block, or "" without pins. Tag look-alikes inside lines are defused. */
export function renderPinned(lines: string[]): string {
  if (lines.length === 0) return "";
  return `<pinned>\n${lines.map(defuseTags).join("\n")}\n</pinned>\n`;
}
