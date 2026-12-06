// The repo's docs map as a content block before <chat> (pure).
import { bytes, defuseTags, headBytes } from "./nodes.ts";

export const DOCS_MAP_PATH = "mina/mina-map.md";
export const DOCS_MAP_CAP = 16 * 1024;

/** `<docs-map path="…">` block for the map's text, or "" when there is no map. Over the cap the head is kept and a marker names the file to read. */
export function renderDocsMap(text: string | undefined, path = DOCS_MAP_PATH, cap = DOCS_MAP_CAP): string {
  if (text === undefined) return "";
  const safe = defuseTags(text).replace(/\s+$/, "");
  const body = bytes(safe) > cap ? `${headBytes(safe, cap)}\n(clipped: the map is ${Math.ceil(bytes(safe) / 1024)} KB; read ${path} for the rest)` : safe;
  return `<docs-map path="${path}">\n${body}\n</docs-map>\n`;
}
