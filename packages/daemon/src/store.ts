import * as fs from "node:fs";
import { join } from "node:path";
import { Store, type Kind } from "./core.ts";

export interface AppendMeta {
  agent: string;
  key?: string;
}

// pi-unii's Store.appendMessage has no room for agent/key and its index is private, so this mirrors its write path.
export class DaemonStore extends Store {
  keys = new Map<string, number>();

  loadMessages(): number {
    const n = super.loadMessages();
    const dir = join(this.dir, "main");
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort() : [];
    for (const f of files)
      for (const line of fs.readFileSync(join(dir, f), "utf8").split("\n")) {
        if (!line.includes('"key":')) continue; // parse only what can carry a key
        const m = JSON.parse(line);
        if (typeof m.key === "string") this.keys.set(m.key, m.i);
      }
    return n;
  }

  appendMessage(kind: Kind, text: string, at?: number, meta?: AppendMeta): any {
    const date = new Date(at !== undefined && Number.isFinite(at) ? at : Date.now()).toISOString();
    const loc: any[] = (this as any).loc;
    const i = loc.length;
    const msg = { i, kind, text, size: Buffer.byteLength(text, "utf8"), date, agent: meta?.agent ?? "", ...(meta?.key !== undefined && { key: meta.key }) };
    const file = `${date.slice(0, 10)}.jsonl`;
    const line = JSON.stringify(msg) + "\n";
    const dir = join(this.dir, "main");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, file);
    const off = fs.existsSync(path) ? fs.statSync(path).size : 0;
    fs.appendFileSync(path, line, { mode: 0o600 });
    loc[i] = { file, off, len: Buffer.byteLength(line) - 1 };
    this.kinds[i] = kind;
    this.sizes[i] = msg.size;
    this.times[i] = Date.parse(date);
    if (meta?.key !== undefined) this.keys.set(meta.key, i);
    return msg;
  }
}
