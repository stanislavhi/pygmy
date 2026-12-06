// Claude Code-like request bodies.
export const eph = () => ({ type: "ephemeral" });
export const CC_SYSTEM = (repo = "/tmp/repo") => [
  { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.329; cch=00000;" },
  { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: eph() },
  { type: "text", text: `You are an interactive agent.\n# Environment\n - Primary working directory: ${repo}\n - Platform: darwin\n`, cache_control: eph() },
];
export const CC_TOOLS = () => [
  { name: "Agent", description: "spawn", input_schema: { type: "object" } },
  { name: "Bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } },
  { name: "Read", description: "read", input_schema: { type: "object" }, cache_control: eph() },
];
export const text = (t: string) => ({ type: "text", text: t });
export const user = (...c: any[]) => ({ role: "user", content: c.map((x) => (typeof x === "string" ? text(x) : x)) });
export const asst = (...c: any[]) => ({ role: "assistant", content: c.map((x) => (typeof x === "string" ? text(x) : x)) });
export const toolUse = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
export const toolResult = (id: string, content: any, is_error = false) => ({ type: "tool_result", tool_use_id: id, content, ...(is_error && { is_error }) });
export const reminder = (t = "ctx") => text(`<system-reminder>\n${t}\n</system-reminder>`);
export const withMark = (m: any) => {
  const c = m.content.at(-1);
  c.cache_control = eph();
  return m;
};
export const ccReq = (messages: any[], repo = "/tmp/repo", over: Record<string, unknown> = {}) => ({
  model: "claude-sonnet-4-5",
  max_tokens: 32000,
  stream: true,
  system: CC_SYSTEM(repo),
  tools: CC_TOOLS(),
  metadata: { user_id: "user_abc_account__session_11111111-2222-3333-4444-555555555555" },
  messages,
  ...over,
});

import * as fs from "node:fs";
/** The three requests recorded from Claude Code 2.1.329 (long texts redacted), as {body, status, usage}. */
export const recorded = (): any[] =>
  fs.readFileSync(new URL("./fixtures/cc-2.1.329-recorded.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));
export const sysMsg = (t: string, mark = false) => ({ role: "system", content: [{ type: "text", text: t, ...(mark && { cache_control: { type: "ephemeral", ttl: "1h" } }) }] });
export const stripMarks = (x: any): any => JSON.parse(JSON.stringify(x, (k, v) => (k === "cache_control" ? undefined : v)));
export const allMarks = (b: any): any[] => [...(b.tools ?? []), ...(b.system ?? []), ...b.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))].filter((x: any) => x.cache_control).map((x: any) => x.cache_control);

/** Strict alternation of user/assistant (system messages may sit anywhere, as in Claude Code's own requests), first user, every tool_result answers a tool_use of the previous assistant message. */
export function validShape(all: any[]): string | undefined {
  // API rule (400 seen live): a role:system message must be immediately followed by an assistant message, or be the last
  for (let i = 0; i < all.length; i++) if (all[i].role === "system" && i < all.length - 1 && all[i + 1].role !== "assistant") return `role 'system' at ${i} must precede an assistant message or end the array`;
  const messages = all.filter((m) => m.role !== "system");
  if (messages[0]?.role !== "user") return "first message is not user";
  for (let i = 1; i < messages.length; i++) if (messages[i].role === messages[i - 1].role) return `messages ${i - 1} and ${i} have the same role`;
  for (let i = 0; i < messages.length; i++) {
    const c = messages[i].content;
    const results = Array.isArray(c) ? c.filter((b: any) => b.type === "tool_result").map((b: any) => b.tool_use_id) : [];
    const prevUses = i > 0 && Array.isArray(messages[i - 1].content) ? messages[i - 1].content.filter((b: any) => b.type === "tool_use").map((b: any) => b.id) : [];
    for (const r of results) if (!prevUses.includes(r)) return `tool_result ${r} has no tool_use before it`;
    for (const u of prevUses) if (messages[i].role === "user" && !results.includes(u)) return `tool_use ${u} has no result`;
  }
  return undefined;
}
export const marks = (b: any): number => [...(b.tools ?? []), ...(b.system ?? []), ...b.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))].filter((x: any) => x.cache_control).length;
