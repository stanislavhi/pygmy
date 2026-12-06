// Date prefix of coarse view lines (R4): local calendar days of the first and last message the line covers.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "[Oct 3]", "[Oct 3-8]" (same month), "[Sep 28-Oct 2]", or "" when a timestamp is unknown. Year is not shown. */
export function dateRange(firstMs: number | undefined, lastMs: number | undefined): string {
  if (firstMs === undefined || lastMs === undefined || !Number.isFinite(firstMs) || !Number.isFinite(lastMs)) return "";
  const a = new Date(Math.min(firstMs, lastMs));
  const b = new Date(Math.max(firstMs, lastMs));
  const da = `${MONTHS[a.getMonth()]} ${a.getDate()}`;
  if (a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()) return `[${da}]`;
  return a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear() ? `[${da}-${b.getDate()}]` : `[${da}-${MONTHS[b.getMonth()]} ${b.getDate()}]`;
}

const p2 = (n: number) => String(n).padStart(2, "0");
/** "now: 2026-11-19 14:32 GMT+1 (13:32 UTC)": the current time for the closing tail block. */
export function nowLine(ms: number): string {
  const d = new Date(ms);
  const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value ?? "local";
  return `now: ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} ${zone.replace(/\s+/g, "")} (${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC)`;
}
