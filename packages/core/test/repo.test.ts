import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { chatDir, repoKey, slugOf } from "../src/io/repo.ts";

test("chatDir(root, key) is <root>/<basename>-<12 hex of sha256(key)>; the root is passed in", () => {
  assert.equal(chatDir("/r", "/w/my proj"), `/r/${slugOf("/w/my proj")}`);
  assert.match(slugOf("/w/my proj"), /^my_proj-[0-9a-f]{12}$/);
  assert.notEqual(chatDir("/a", "/x/p"), chatDir("/b", "/x/p"));
  assert.equal(chatDir("/r", "/"), `/r/${slugOf("/")}`);
});

test("chatDir equals pi-unii's path for the same cwd (pi-unii is read-only here)", async (t) => {
  const PI = process.env.PYGMY_PARITY_PI_UNII || join(os.homedir(), ".pi", "agent", "packages", "pi-unii");
  if (!fs.existsSync(join(PI, "boundary", "repo.ts"))) return t.skip("pi-unii not found");
  const pi = await import(join(PI, "boundary", "repo.ts"));
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "pygmy-chatdir-")));
  for (const cwd of [dir, join(dir, ".hidden dir"), "/", "/a/" + "n".repeat(80)]) {
    assert.equal(chatDir(join(os.homedir(), ".pi", "agent", "unii"), cwd), pi.chatDir(cwd), cwd);
    assert.equal(slugOf(cwd), pi.slugOf(cwd));
  }
  assert.equal(repoKey(dir), pi.repoKey(dir));
  fs.rmSync(dir, { recursive: true });
});
