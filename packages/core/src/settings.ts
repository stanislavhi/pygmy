export class SettingsError extends Error {}

export const SETTING_KEYS = ["tailKb", "tailStepKb", "viewLowKb", "viewHighKb", "turnKb", "windowTokens", "concurrency", "model", "agentName", "historySearch"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];
export type Values = Partial<Record<SettingKey, number | string>>;
export type Source = "flag" | "env" | "repo" | "user" | "default";
/** Per-key overrides from flags or env; `profile` names the profile to start from. */
export type Overrides = Values & { profile?: string };
export interface Config {
  file: string;
  profile?: string;
  profiles: Record<string, Values>;
  /** Repo-layer values that were dropped or clamped: setting names only, never file content. */
  ignored: string[];
}
export type Layer = "repo" | "user";
export interface Settings {
  readonly profile: string;
  readonly tailKb: number;
  readonly tailStepKb: number;
  readonly viewLowKb: number;
  readonly viewHighKb: number;
  readonly turnKb: number;
  readonly windowTokens: number | undefined;
  readonly concurrency: number;
  readonly model: string | undefined;
  readonly agentName: string;
  readonly historySearch: string;
  readonly profileSource: Source;
  readonly ignored: readonly string[];
  readonly sources: Readonly<Record<SettingKey | "profile", Source>>;
}

export const MAX_TURN_KB = 768;
const BASE: Required<Pick<Settings, "tailKb" | "tailStepKb" | "viewLowKb" | "viewHighKb" | "turnKb" | "concurrency" | "agentName" | "historySearch">> = { tailKb: 256, tailStepKb: 64, viewLowKb: 64, viewHighKb: 128, turnKb: 0, concurrency: 4, agentName: "Pygmy", historySearch: "" };
export const BUILTIN_PROFILES: Readonly<Record<string, Values>> = {
  default: {},
  lean: { tailKb: 128, viewLowKb: 32, viewHighKb: 64 },
  deep: { tailKb: 512, tailStepKb: 128, viewLowKb: 128, viewHighKb: 256 },
};

interface Rule {
  min: number;
  exclusive?: boolean;
  max?: number;
  integer?: boolean;
}
const STRINGS = ["model", "agentName", "historySearch"] as const;
const RULES: Record<Exclude<SettingKey, (typeof STRINGS)[number]>, Rule> = {
  tailKb: { min: 0, exclusive: true },
  tailStepKb: { min: 0 },
  viewLowKb: { min: 0, exclusive: true },
  viewHighKb: { min: 0, exclusive: true },
  turnKb: { min: 0, max: MAX_TURN_KB },
  windowTokens: { min: 0, exclusive: true, integer: true },
  concurrency: { min: 1, max: 64, integer: true },
};

/** A problem with one value, or undefined when it is valid. */
export function badValue(key: SettingKey, v: unknown): string | undefined {
  if (key === "model") return typeof v === "string" && v.trim() ? undefined : "must be a non-empty string";
  // one word: it becomes the lowercase kind label "name:" in the view, and the label must not contain a space or colon
  if (key === "agentName") return typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(v) ? undefined : "must be one word of letters, digits, _ or -, starting with a letter, at most 32 characters";
  if (key === "historySearch") return typeof v === "string" && (v === "" || (v.includes("{q}") && !/[`\n\r]/.test(v))) ? undefined : "must be empty or a command containing {q}, without backtick or newline";
  if (typeof v !== "number" || !Number.isFinite(v)) return "must be a number";
  const r = RULES[key];
  if (r.integer && !Number.isInteger(v)) return "must be an integer";
  if (r.exclusive ? v <= r.min : v < r.min) return r.exclusive ? `must be greater than ${r.min}` : `must be at least ${r.min}`;
  if (r.max !== undefined && v > r.max) return `must be at most ${r.max}`;
  return undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What a repo's .pygmy.json may set: sizes within hard caps. A cloned repo is untrusted input; everything else comes from the user file, env or flags. */
export const REPO_CAPS: Readonly<Partial<Record<SettingKey, number>>> = { tailKb: 1024, tailStepKb: 256, viewLowKb: 256, viewHighKb: 512, turnKb: MAX_TURN_KB };
/** The ceiling of windowTokens, for every layer. */
export const MAX_WINDOW_TOKENS = 1_000_000;
const PROFILE_NAME = /^[A-Za-z0-9_-]{1,32}$/;

function checkValues(raw: unknown, label: string, layer: Layer, ignored: Set<string>): Values {
  if (!isObj(raw)) throw new SettingsError(`${label} must be an object`);
  const out: Values = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!(SETTING_KEYS as readonly string[]).includes(k)) throw new SettingsError(`${label}: unknown key`);
    const key = k as SettingKey;
    if (layer === "repo" && REPO_CAPS[key] === undefined) {
      ignored.add(key);
      continue;
    }
    const cap = layer === "repo" ? REPO_CAPS[key] : undefined;
    const over = cap !== undefined && typeof v === "number" && v > cap;
    const val = over ? cap : v;
    const why = badValue(key, val);
    if (why) throw new SettingsError(`${label}: ${key} ${why}`);
    if (over) ignored.add(`${key} (over cap ${cap})`);
    out[key] = val as number | string;
  }
  return out;
}

/** Parses and validates the text of a config file; `file` is only used in messages, and a message never repeats what the file holds. */
export function parseConfig(text: string, file: string, layer: Layer = "user"): Config {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new SettingsError(`${file}: not valid JSON`);
  }
  if (!isObj(j)) throw new SettingsError(`${file}: must be a JSON object`);
  for (const k of Object.keys(j)) if (k !== "profile" && k !== "profiles") throw new SettingsError(`${file}: unknown key`);
  if (j.profile !== undefined && (typeof j.profile !== "string" || !PROFILE_NAME.test(j.profile))) throw new SettingsError(`${file}: profile must be a name of letters, digits, _ or -, at most 32 characters`);
  const profiles: Record<string, Values> = {};
  const ignored = new Set<string>();
  if (j.profiles !== undefined) {
    if (!isObj(j.profiles)) throw new SettingsError(`${file}: profiles must be an object`);
    Object.entries(j.profiles).forEach(([name, v], n) => {
      if (!PROFILE_NAME.test(name)) throw new SettingsError(`${file}: profile #${n}: the name must be letters, digits, _ or -, at most 32 characters`);
      profiles[name] = checkValues(v, `${file}: profile #${n}`, layer, ignored);
    });
  }
  return { file, ...(j.profile !== undefined && { profile: j.profile as string }), profiles, ignored: [...ignored] };
}

const kebab = (k: string): string => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const snake = (k: string): string => k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();

function fromStrings(strs: Record<string, string | undefined>, name: (k: string) => string): Overrides {
  const out: Overrides = {};
  for (const [k, s] of Object.entries(strs)) {
    if (s === undefined || s.trim() === "") continue;
    if (k === "profile") {
      out.profile = s.trim();
      continue;
    }
    if (!(SETTING_KEYS as readonly string[]).includes(k)) throw new SettingsError(`${name(k)}: unknown setting`);
    const v = (STRINGS as readonly string[]).includes(k) ? (k === "historySearch" ? s : s.trim()) : Number(s);
    const why = badValue(k as SettingKey, v);
    if (why) throw new SettingsError(`${name(k)} ${why}`);
    out[k as SettingKey] = v;
  }
  return out;
}

/** `values` is a parseArgs result with camelCase keys (tailKb for --tail-kb). */
export const fromFlags = (values: Record<string, string | undefined>): Overrides => fromStrings(values, (k) => (k === "model" ? "--summarizer-model" : `--${kebab(k)}`));

export function fromEnv(env: NodeJS.ProcessEnv): Overrides {
  const strs: Record<string, string | undefined> = { profile: env.PYGMY_PROFILE };
  for (const k of SETTING_KEYS) strs[k] = env[`PYGMY_${snake(k)}`];
  return fromStrings(strs, (k) => (k === "profile" ? "PYGMY_PROFILE" : `PYGMY_${snake(k)}`));
}

export interface Layers {
  flags: Overrides;
  env: Overrides;
  repo: Config | undefined;
  user: Config | undefined;
}

export function resolveSettings(l: Layers): Settings {
  const names: [Source, string | undefined, string][] = [
    ["flag", l.flags.profile, "--profile"],
    ["env", l.env.profile, "PYGMY_PROFILE"],
    ["repo", l.repo?.profile, l.repo?.file ?? ""],
    ["user", l.user?.profile, l.user?.file ?? ""],
  ];
  const pick = names.find((n) => n[1] !== undefined);
  const [profileSource, chosen, where] = pick ?? (["default", "default", ""] as const);
  const name = chosen as string;
  const known = [...new Set([...Object.keys(BUILTIN_PROFILES), ...Object.keys(l.user?.profiles ?? {}), ...Object.keys(l.repo?.profiles ?? {})])];
  if (!known.includes(name)) throw new SettingsError(profileSource === "repo" || profileSource === "user" ? `${where}: profile is unknown (known: ${known.join(", ")})` : `${where}: profile "${name}" is unknown (known: ${known.join(", ")})`);
  // lowest first; a later layer overwrites per key
  const stack: [Source, Values][] = [
    ["default", BASE],
    ["default", BUILTIN_PROFILES[name] ?? {}],
    ["user", l.user?.profiles[name] ?? {}],
    ["repo", l.repo?.profiles[name] ?? {}],
    ["env", l.env],
    ["flag", l.flags],
  ];
  const v: Values = {};
  const src: Record<string, Source> = { profile: profileSource };
  for (const key of SETTING_KEYS) src[key] = "default";
  for (const [s, vals] of stack)
    for (const key of SETTING_KEYS)
      if (vals[key] !== undefined) {
        v[key] = vals[key];
        src[key] = s;
      }
  if (typeof v.windowTokens === "number") v.windowTokens = Math.min(v.windowTokens, MAX_WINDOW_TOKENS);
  if ((v.viewLowKb as number) > (v.viewHighKb as number)) throw new SettingsError(`viewLowKb (${v.viewLowKb}, ${src.viewLowKb}) is above viewHighKb (${v.viewHighKb}, ${src.viewHighKb})`);
  return Object.freeze({
    profile: name,
    profileSource,
    ignored: Object.freeze([...(l.repo?.ignored ?? [])]),
    tailKb: v.tailKb as number,
    tailStepKb: v.tailStepKb as number,
    viewLowKb: v.viewLowKb as number,
    viewHighKb: v.viewHighKb as number,
    turnKb: v.turnKb as number,
    windowTokens: v.windowTokens as number | undefined,
    concurrency: v.concurrency as number,
    model: v.model as string | undefined,
    agentName: v.agentName as string,
    historySearch: v.historySearch as string,
    sources: Object.freeze(src as Record<SettingKey | "profile", Source>),
  });
}

/** Validates overrides that came over the wire (the client's flags or env); `label` names them in the message. */
export function checkOverrides(o: Overrides, label: string): void {
  const { profile: _profile, ...rest } = o;
  checkValues(rest, label);
}


/**
 * The window a turn is budgeted with. A file (user or repo) can only lower the model's window, because the by-model detection is
 * the only thing standing between a hostile profile and an over-window send; a flag or env value may raise it, up to 1,000,000.
 */
export function windowFor(model: number | undefined, profile: number | undefined, raise: boolean): number | undefined {
  if (profile === undefined) return model;
  return raise || model === undefined ? Math.min(profile, MAX_WINDOW_TOKENS) : Math.min(profile, model);
}

export const mayRaiseWindow = (s: Settings): boolean => s.sources.windowTokens === "flag" || s.sources.windowTokens === "env";
export const effectiveWindow = (model: number | undefined, s: Settings): number | undefined => windowFor(model, s.windowTokens, mayRaiseWindow(s));
