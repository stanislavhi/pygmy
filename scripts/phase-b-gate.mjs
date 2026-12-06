// Phase B gate: pi-unii's own tests run on a /tmp copy whose core/*.ts only re-export packages/core. pi-unii itself is read-only here.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PI = process.env.PYGMY_PARITY_PI_UNII || join(homedir(), ".pi", "agent", "packages", "pi-unii");
const CORE = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "core", "src");
if (!existsSync(join(PI, "core"))) throw new Error(`pi-unii not found at ${PI}`);

const tmp = mkdtempSync(join(tmpdir(), "pygmy-gate-"));
try {
  const copy = join(tmp, "pi-unii");
  cpSync(PI, copy, { recursive: true });
  const missing = [];
  const mapped = [];
  for (const f of readdirSync(join(copy, "core")).filter((x) => x.endsWith(".ts"))) {
    const target = [join(CORE, f), join(CORE, "io", f)].find(existsSync);
    if (!target) {
      missing.push(f);
      continue;
    }
    let shim = `export * from ${JSON.stringify(target)};\n`;
    if (f === "prompt.ts") {
      // packages/core ships no history-search command; pi-unii's prompt has one. Rebuild UNII_PROMPT with pi-unii's own command (read from its prompt.ts) so its tests see its text.
      const m = /use \\`([^`\\]+)\\` via bash\./.exec(readFileSync(join(PI, "core", "prompt.ts"), "utf8"));
      if (m) shim += `import { PI_UNII_SETTINGS, promptFor } from ${JSON.stringify(target)};\nexport const UNII_PROMPT = promptFor({ ...PI_UNII_SETTINGS, historySearch: ${JSON.stringify(m[1].replace("<phrase>", "{q}"))} });\n`;
    }
    writeFileSync(join(copy, "core", f), shim);
    mapped.push(`${f} -> ${target.slice(CORE.length + 1)}`);
  }
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--test", ...readdirSync(join(copy, "test")).filter((x) => x.endsWith(".test.ts")).map((x) => join("test", x))], { cwd: copy, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, maxBuffer: 1 << 28 });
  const out = run.stdout + run.stderr;
  const num = (k) => Number(new RegExp(`^# ${k} (\\d+)`, "m").exec(out)?.[1] ?? NaN);
  console.log(`re-exported: ${mapped.length} core files; no equivalent in packages/core: ${missing.join(", ") || "none"}`);
  console.log(`tests ${num("tests")}  pass ${num("pass")}  fail ${num("fail")}`);
  const failed = [...out.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  for (const name of [...new Set(failed)]) console.log(`FAIL ${name}`);
  for (const m of out.matchAll(/^\s*error: \|?-?\s*\n?\s*(.*)$/gm)) console.log(`  why: ${m[1].slice(0, 200)}`);
  process.exitCode = run.status === 0 ? 0 : 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
