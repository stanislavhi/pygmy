// Runs a scripted pi session through an extension (pi-unii's or the adapter's) on a fake pi and records everything it does.
import * as fs from "node:fs";
import { join } from "node:path";
import { fakeEnv, fakePi, idleLine, tmpdir, until } from "./rig.ts";

const words = (tag: string, n: number) => `${tag} ` + "word ".repeat(n);
export const pairs = (from: number, to: number, big = 120): any[] => {
  const out: any[] = [];
  let t = 1000 + from * 3;
  for (let k = from; k < to; k++) {
    out.push({ role: "user", content: k % 2 ? `user ${k} asks about table_${k}` : words(`user${k}`, big), timestamp: t++ });
    out.push({ role: "assistant", content: [{ type: "text", text: words(`reply${k}`, big / 2) }], timestamp: t++ });
  }
  return out;
};

const KB = 1024;
export interface Script {
  tailBytes: number;
  tailStep: number;
  viewHigh: number;
  viewLow: number;
  window: number;
  big?: number;
  turns: [number, number][];
  extras?: boolean;
}

const norm = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, x) => (k === "timestamp" ? undefined : typeof x === "string" ? x.replace(/now: [^"\\\n]*/g, "now: X") : x)));
const toPayload = (msgs: any[], system: string, model: any): any => {
  const cc = { type: "ephemeral" };
  const messages = msgs.map((m) => ({ role: m.role === "toolResult" ? "user" : m.role, content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content.map((b: any) => ({ ...b })) }));
  const last = messages[messages.length - 1].content;
  last[last.length - 1].cache_control = { ...cc };
  return { model: model.id, tools: [{ name: "read", cache_control: { ...cc } }], system: [{ type: "text", text: system, cache_control: { ...cc } }, { type: "text", text: "id", cache_control: { ...cc } }], messages };
};

export async function drive(indexPath: string, sc: Script) {
  const home = tmpdir("pygmy-home-");
  const repo = tmpdir("pygmy-repo-");
  fs.mkdirSync(join(repo, "mina"));
  fs.writeFileSync(join(repo, "mina", "mina-map.md"), "# map\nA -> b.md\n");
  const saved = { HOME: process.env.HOME, depth: process.env.PI_SUBAGENT_DEPTH, auto: process.env.PI_UNII_AUTO };
  process.env.HOME = home;
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env.PI_UNII_AUTO;
  const rec: any[] = [];
  const env = fakeEnv({ cwd: repo, window: sc.window });
  const fp = fakePi({ "unii-tail-kb": String(sc.tailBytes / KB), "unii-tail-step-kb": String(sc.tailStep / KB), "unii-view-high-kb": String(sc.viewHigh / KB), "unii-view-low-kb": String(sc.viewLow / KB), "unii-concurrency": "1" });
  const { ctx } = env;
  const polled = { ...ctx, ui: { notify: (m: string) => ((polled as any).last = m), setStatus() {} } };
  const settled = async () => {
    await until(() => {
      fp.command("status", polled);
      return idleLine((polled as any).last ?? "");
    });
  };
  try {
    (await import(indexPath)).default(fp.pi);
    await fp.emit("session_start", {}, ctx);
    const transcript: any[] = [];
    for (const [from, to] of sc.turns) {
      const ms = pairs(from, to, sc.big);
      for (const m of ms.slice(0, -2)) {
        transcript.push(m);
        await fp.emit("message_end", { message: m }, ctx);
      }
      await settled();
      const [u, a] = ms.slice(-2);
      const ev: any = { systemPromptOptions: { appendSystemPrompt: "" } };
      await fp.emit("before_agent_start", ev, ctx);
      rec.push(["system", ev.systemPromptOptions.appendSystemPrompt.length, ev.systemPromptOptions.appendSystemPrompt.slice(0, 80)]);
      await fp.emit("agent_start", {}, ctx);
      transcript.push(u);
      await fp.emit("message_end", { message: u }, ctx);
      const r = await fp.emit("context", { messages: transcript }, ctx);
      const sentMsgs = r?.messages ?? transcript;
      rec.push(["context", !!r, norm(sentMsgs)]);
      const payload = await fp.emit("before_provider_request", { payload: toPayload(sentMsgs, "SYS", env.model) }, ctx);
      rec.push(["payload", norm(payload)]);
      const tokens = Math.ceil(JSON.stringify(payload).length / 3.5);
      transcript.push(a);
      await fp.emit("message_end", { message: { ...a, usage: { input: tokens, cacheRead: 0, cacheWrite: 0, output: 50 } } }, ctx);
      await fp.emit("agent_end", {}, ctx);
      await settled();
    }
    if (sc.extras) {
      await fp.command("status", ctx);
      await fp.command("pin", ctx);
      await fp.command("pins", ctx);
      const tool = async (name: string, p: any) => rec.push(["tool", name, p, (await fp.tools.get(name).execute("id", p)).content[0].text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z \(local: [^)]*\)/, "DATE")]);
      await tool("zoom", { id: 0, n: 1 });
      await tool("zoom", { id: 0, n: 8, depth: 2 });
      await tool("date", { id: 3 });
      await tool("pin", { id: 2 });
      await tool("unpin", { id: 2 });
      await fp.command("unpin 99", ctx);
      await fp.command("bogus", ctx);
      rec.push(["compact", await fp.emit("session_before_compact", { reason: "threshold", preparation: { messagesToSummarize: [] } }, ctx), await fp.emit("session_before_compact", { reason: "overflow", preparation: { messagesToSummarize: [] } }, ctx)]);
      await fp.command("off", ctx);
      await fp.command("on --no-import", ctx);
      await settled();
    }
    await fp.emit("session_shutdown", {}, ctx);
    const dir = join(home, ".pi", "agent", "unii");
    const files: Record<string, string> = {};
    for (const slug of fs.readdirSync(dir)) for (const f of ["view.json", "pins.json", "sessions.json"]) if (fs.existsSync(join(dir, slug, f))) files[f] = fs.readFileSync(join(dir, slug, f), "utf8");
    const dedup = env.status.filter((s, i, a) => i === 0 || s !== a[i - 1]);
    return { rec, notes: JSON.parse(JSON.stringify(env.notes).replaceAll(repo, "REPO").replace(/p50 \d+ ms, p95 \d+ ms/g, "p50 T, p95 T")), status: dedup, sent: env.sent.map((s) => norm({ system: s.system, messages: s.messages, payload: s.payload })), files, home, repo };
  } finally {
    for (const [k, v] of [["HOME", saved.HOME], ["PI_SUBAGENT_DEPTH", saved.depth], ["PI_UNII_AUTO", saved.auto]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}
