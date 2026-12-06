// Identifiers kept through merges without a model: extracted from message text, carried on tree nodes (R2).
export const MAX_IDS = 12;
const MAX_ID_LEN = 120;
/** Only the opening of a message is scanned: ids are a hint, and a huge tool output must not cost time. */
export const SCAN_CHARS = 64 * 1024;
// Real token shapes only: a lookalike word (sk_hotel_id, ASIA_PACIFIC_bookings) must stay an id.
const TOKEN_SHAPES: RegExp[] = [
  /^gh[pousr]_[A-Za-z0-9]{30,}/,
  /^github_pat_/,
  /^(?:sk|rk)_(?:live|test)_/,
  /^sk-(?:proj|ant)-/,
  /^sk-[A-Za-z0-9_]{20,}/, // no '-': a kebab path such as sk-hotel-availability-service stays an id
  /^AIza[0-9A-Za-z_-]{35}/,
  /^xox[abprs]-/,
  /^(?:AKIA|ASIA)[A-Z0-9]{16}$/,
  /^glpat-/,
];
const JWT = /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
/** Candidates that look like credentials never become ids (they would be copied into every merge and shown). */
export function looksSecret(id: string): boolean {
  if (JWT.test(id)) return true;
  if ([id, ...id.split(/[\/.]/)].some((t) => TOKEN_SHAPES.some((re) => re.test(t)))) return true;
  return id.split(/[_./-]/).some((seg) => seg.length >= 32 && (/^[0-9a-fA-F]+$/.test(seg) || (/^[A-Za-z0-9+=]+$/.test(seg) && /[A-Z]/.test(seg) && /[a-z]/.test(seg) && /\d/.test(seg))));
}
/** Longest rendered {ids} suffix, bytes. */
export const MAX_SUFFIX_BYTES = 160;

// Applied in this order; each pass blanks what it matched, so a path is not also read as a snake_case or dotted name.
const PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9_.@\/~-])(?:~\/|\.{1,2}\/|\/)?(?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_@-][A-Za-z0-9_.@-]*\.[A-Za-z][A-Za-z0-9]{0,7}(?![A-Za-z0-9_])/g, // path with / and an extension
  /(?<![A-Za-z0-9_-])[A-Z][A-Z0-9]+-\d+(?![A-Za-z0-9_])/g, // Jira-like key
  /(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){2,}(?![A-Za-z0-9_])/g, // dotted a.b.c
  /(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+(?![A-Za-z0-9_])/g, // snake_case, 2+ parts
];

/** The candidate with the [A-Za-z0-9_-] characters around it: a fragment of a longer token is judged as that token. */
function run(src: string, from: number, to: number): string {
  let a = from;
  let b = to;
  while (a > 0 && from - a < 256 && /[A-Za-z0-9_-]/.test(src[a - 1])) a--;
  while (b < src.length && b - to < 256 && /[A-Za-z0-9_-]/.test(src[b])) b++;
  return src.slice(a, b);
}

/**
 * Identifiers of `text`, oldest first (the last one is the most recent). Over `cap`, the most recent are kept;
 * position never ties, so frequency only orders ids whose last occurrence is equal (none in practice).
 */
export function extractIds(text: string, cap = MAX_IDS): string[] {
  const src = text.length > SCAN_CHARS ? text.slice(0, SCAN_CHARS) : text;
  let rest = src;
  const found = new Map<string, { last: number; count: number }>();
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    for (const m of rest.matchAll(re)) {
      const id = m[0];
      const at = m.index!;
      if (id.length > MAX_ID_LEN || looksSecret(id) || looksSecret(run(src, at, at + id.length))) continue;
      const e = found.get(id);
      if (e) {
        e.last = Math.max(e.last, at);
        e.count++;
      } else found.set(id, { last: at, count: 1 });
    }
    rest = rest.replace(re, (s) => " ".repeat(s.length));
  }
  const all = [...found].sort((a, b) => a[1].last - b[1].last || a[1].count - b[1].count);
  return all.slice(-cap).map(([id]) => id);
}

/** Union of two adjacent children's ids (a older, b newer), oldest first; over `cap`, the newest are kept. */
export function unionIds(a: readonly string[], b: readonly string[], cap = MAX_IDS): string[] {
  const inB = new Set(b);
  return [...a.filter((x) => !inB.has(x)), ...b].slice(-cap);
}

/** Ids as read from disk: anything but an array of strings is empty (old chats have none). */
export function cleanIds(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= MAX_ID_LEN && !looksSecret(x)).slice(-MAX_IDS) : [];
}

/** The ids a line still needs to show: those its text does not already contain. */
export const hiddenIds = (ids: readonly string[] | undefined, text: string): string[] => (ids ?? []).filter((x) => !text.includes(x));

/** " {a, b}" or "". */
export function idsSuffix(shown: readonly string[]): string {
  let ids = shown;
  const make = () => ` {${ids.join(", ")}}`;
  while (ids.length > 0 && Buffer.byteLength(make(), "utf8") > MAX_SUFFIX_BYTES) ids = ids.slice(1); // oldest first
  return ids.length ? make() : "";
}
