// Multi-level zoom (R1): which lines lie `depth` levels below a line, and the output cap.
import { span } from "./tree.ts";

export const MAX_DEPTH = 4;
export const ZOOM_CAP_BYTES = 64 * 1024;
export const TRUNCATED = "(truncated: zoom deeper on a line)";

/** Lines `depth` levels below node (l, i), oldest first; the bottom is level 0 (one message per line). */
export function zoomTargets(l: number, i: number, depth: number): [number, number][] {
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH) throw new Error(`depth must be an integer 1..${MAX_DEPTH}`);
  const down = Math.min(depth, l);
  const nl = l - down;
  const k = span(down);
  return Array.from({ length: k }, (_, x) => [nl, i * k + x] as [number, number]);
}

/** Whole lines up to `max` bytes; when something is cut, the marker is the last line. */
export function capLines(lines: string[], max = ZOOM_CAP_BYTES): string {
  const out: string[] = [];
  let used = 0;
  for (const ln of lines) {
    const b = Buffer.byteLength(ln, "utf8") + 1;
    if (used + b > max) {
      out.push(TRUNCATED);
      return out.join("\n");
    }
    used += b;
    out.push(ln);
  }
  return out.join("\n");
}
