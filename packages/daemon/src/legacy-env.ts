import { SettingsError } from "./core.ts";

/** Daemon, proxy and CLI variables that were UNII_<name> before the rename; pi-unii reads none of them (it reads PI_UNII_AUTO and UNII_DEBUG_PAYLOAD_FILE). */
export const LEGACY_ENV = [
  "HOME", "REPO", "MODEL", "START_WAIT_MS",
  "UPSTREAM_URL", "UPSTREAM_HEADERS_FILE",
  "PROXY_PORT", "PROXY_UPSTREAM", "PROXY_MODE", "PROXY_MERGE_SYSTEM", "PROXY_SYSTEM_PLACEMENT", "PROXY_RECORD", "PROXY_WINDOW", "PROXY_PLAN_MS", "PROXY_TIMEOUT_MS",
  "TAIL_KB", "TAIL_STEP_KB", "VIEW_LOW_KB", "VIEW_HIGH_KB", "CONCURRENCY",
] as const;

/** A stale setup must fail loudly: a former UNII_ name of that list is never read as its PYGMY_ one. */
export function refuseLegacyEnv(env: NodeJS.ProcessEnv): void {
  for (const name of LEGACY_ENV) {
    const k = `UNII_${name}`;
    if (env[k] !== undefined) throw new SettingsError(`${k} is no longer read; set PYGMY_${name} instead (and unset ${k})`);
  }
}
