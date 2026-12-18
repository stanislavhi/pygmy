import test from "node:test";
import assert from "node:assert/strict";
import { chatDir, repoKey, slugOf } from "../src/io/repo.ts";

test("chatDir(root, key) is <root>/<basename>-<12 hex of sha256(key)>; the root is passed in", () => {
  assert.equal(chatDir("/r", "/w/my proj"), `/r/${slugOf("/w/my proj")}`);
  assert.match(slugOf("/w/my proj"), /^my_proj-[0-9a-f]{12}$/);
  assert.notEqual(chatDir("/a", "/x/p"), chatDir("/b", "/x/p"));
  assert.equal(chatDir("/r", "/"), `/r/${slugOf("/")}`);
});
