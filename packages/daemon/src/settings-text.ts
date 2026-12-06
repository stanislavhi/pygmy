import { SETTING_KEYS, type Settings } from "./core.ts";

const SRC: Record<string, string> = { flag: "flag", env: "env", repo: "repo .pygmy.json", user: "user config.json", default: "default" };

export function settingsText(s: Settings): string {
  const val = (k: (typeof SETTING_KEYS)[number]) => {
    const v = s[k];
    return `${k} ${v === undefined ? "unset" : v === "" ? "none" : v}${k === "turnKb" && v === 0 ? " (dynamic)" : ""} (${s.sources[k]})`;
  };
  return [`profile: ${s.profile} (${s.profileSource})`, ...SETTING_KEYS.map((k) => `  ${val(k)}`), ...(s.ignored.length ? [`ignored-repo-setting: ${s.ignored.join(", ")} (the repo file may set sizes within caps only)`] : []), `sources: flag = pygmy claude flags, env = PYGMY_* variables, repo = ${SRC.repo}, user = ${SRC.user}, default = built-in`].join("\n");
}
