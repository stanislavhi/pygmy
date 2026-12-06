import test from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "./helpers.ts";
import { startDaemon } from "../src/daemon.ts";
import { startProxy } from "../src/proxy.ts";
import { LEGACY_ENV, refuseLegacyEnv } from "../src/legacy-env.ts";
import { SettingsError } from "../src/core.ts";

test("refuseLegacyEnv: only the named former variables are refused, each with its PYGMY_ name", () => {
  assert.ok(LEGACY_ENV.length >= 18);
  for (const name of LEGACY_ENV) assert.throws(() => refuseLegacyEnv({ [`UNII_${name}`]: "1" }), (e: any) => e instanceof SettingsError && e.message === `UNII_${name} is no longer read; set PYGMY_${name} instead (and unset UNII_${name})`, name);
  assert.throws(() => refuseLegacyEnv({ UNII_HOME: "/x" }), /UNII_HOME is no longer read; set PYGMY_HOME/);
  assert.doesNotThrow(() => refuseLegacyEnv({ UNII_DEBUG_PAYLOAD_FILE: "/tmp/x", UNII_FOO: "1", UNII_PROMPT: "x", PI_UNII_AUTO: "0", PYGMY_HOME: "/x" }));
});

test("variables pi-unii reads or that never were pygmy's do not stop the daemon or the proxy", async () => {
  const home = mkdir("pygmy-home-");
  const env = { PYGMY_HOME: home, UNII_DEBUG_PAYLOAD_FILE: "/tmp/never-written", UNII_FOO: "1" };
  const d = await startDaemon({ home, env, llm: null });
  await d.close();
  const p = await startProxy({ home, env: { ...env, PYGMY_PROXY_PORT: "0", PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1" } });
  await p.close();
  await assert.rejects(startDaemon({ home, env: { ...env, UNII_HOME: "/x" }, llm: null }), /UNII_HOME is no longer read/);
});
