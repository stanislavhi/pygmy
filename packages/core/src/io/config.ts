import * as fs from "node:fs";
import { dirname, join, sep } from "node:path";
import { parseConfig, SettingsError, type Config, type Layer } from "../settings.ts";

const MAX_BYTES = 64 * 1024;
const cache = new Map<string, { sig: string; config: Config }>();

/**
 * undefined when the file does not exist; a bad file throws a SettingsError that names the file and never repeats its content.
 * A repo file (`root` is the repo) must be a regular file inside the repo: no symlink, and its real path under the real root.
 * Re-read only when size or mtime changed.
 */
export function readConfig(file: string, layer: Layer = "user", root?: string): Config | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return undefined;
    throw new SettingsError(`${file}: cannot read (${e?.code ?? "error"})`);
  }
  if (st.isSymbolicLink() && layer === "repo") throw new SettingsError(`${file}: a repo config must not be a symbolic link`);
  if (layer === "repo") {
    let real: string;
    let realRoot: string;
    try {
      real = fs.realpathSync(file);
      realRoot = fs.realpathSync(root ?? dirname(file));
    } catch (e: any) {
      throw new SettingsError(`${file}: cannot read (${e?.code ?? "error"})`);
    }
    if (real !== join(realRoot, ".pygmy.json") && !real.startsWith(realRoot + sep)) throw new SettingsError(`${file}: the real path is outside the repo`);
  }
  if (st.isSymbolicLink()) st = fs.statSync(file);
  if (!st.isFile()) throw new SettingsError(`${file}: not a file`);
  if (st.size > MAX_BYTES) throw new SettingsError(`${file}: over 64 KB`);
  const k = `${layer}\0${file}`;
  const sig = `${st.size}:${st.mtimeMs}`;
  const hit = cache.get(k);
  if (hit?.sig === sig) return hit.config;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e: any) {
    throw new SettingsError(`${file}: cannot read (${e?.code ?? "error"})`);
  }
  const config = parseConfig(text, file, layer);
  cache.set(k, { sig, config });
  return config;
}
