import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { readConfig } from "../src/io/config.ts";
import { SettingsError } from "../src/settings.ts";

const tmp = () => fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "pygmy-cfg-")));
const refused = (fn: () => unknown, re: RegExp) => assert.throws(fn, (e: any) => e instanceof SettingsError && re.test(e.message), String(re));

test("a repo file that is a symlink is refused, even to a valid file inside the repo", () => {
  const repo = tmp();
  fs.writeFileSync(join(repo, "real.json"), "{}");
  fs.symlinkSync(join(repo, "real.json"), join(repo, ".pygmy.json"));
  refused(() => readConfig(join(repo, ".pygmy.json"), "repo", repo), /symbolic link/);
  fs.rmSync(repo, { recursive: true });
});

test("a repo file whose real path is outside the repo is refused (a symlinked directory)", () => {
  const repo = tmp();
  const other = tmp();
  fs.writeFileSync(join(other, ".pygmy.json"), "{}");
  fs.mkdirSync(join(repo, "sub"));
  fs.symlinkSync(other, join(repo, "sub", "link"));
  refused(() => readConfig(join(repo, "sub", "link", ".pygmy.json"), "repo", repo), /outside the repo/);
  assert.deepEqual(readConfig(join(other, ".pygmy.json"), "repo", other)?.profiles, {}, "inside its own root it is fine");
  fs.rmSync(repo, { recursive: true });
  fs.rmSync(other, { recursive: true });
});

test("a file over 64 KB is refused, in both layers, without reading it", () => {
  const d = tmp();
  const f = join(d, ".pygmy.json");
  fs.writeFileSync(f, JSON.stringify({ profiles: { default: { tailKb: 1 } }, pad: "x".repeat(64 * 1024) }));
  refused(() => readConfig(f, "repo", d), /over 64 KB/);
  refused(() => readConfig(f, "user"), /over 64 KB/);
  fs.writeFileSync(f, JSON.stringify({ profiles: { default: { tailKb: 1 } } }));
  assert.equal(readConfig(f, "repo", d)?.profiles.default.tailKb, 1);
  fs.rmSync(d, { recursive: true });
});

test("errors do not echo file content or keys", () => {
  const d = tmp();
  const f = join(d, ".pygmy.json");
  fs.writeFileSync(f, '{"SECRETKEY": "SECRETVALUE"');
  try {
    readConfig(f, "repo", d);
    assert.fail("accepted");
  } catch (e: any) {
    assert.ok(!/SECRET/.test(e.message), e.message);
  }
  fs.writeFileSync(f, '{"SECRETKEY": "SECRETVALUE"}');
  try {
    readConfig(f, "repo", d);
    assert.fail("accepted");
  } catch (e: any) {
    assert.ok(e instanceof SettingsError && !/SECRET/.test(e.message), e.message);
  }
  fs.rmSync(d, { recursive: true });
});

test("a missing file is undefined; a change of the file is seen; the layer is part of the cache", () => {
  const d = tmp();
  const f = join(d, ".pygmy.json");
  assert.equal(readConfig(f, "repo", d), undefined);
  fs.writeFileSync(f, JSON.stringify({ profiles: { default: { model: "m", tailKb: 9 } } }));
  assert.deepEqual(readConfig(f, "repo", d)?.ignored, ["model"]);
  assert.equal(readConfig(f, "user")?.profiles.default.model, "m", "same file, other layer, other result");
  fs.rmSync(d, { recursive: true });
});
