// Reads <cwd>/mina/mina-map.md; the rendered block stays the same string until the file's mtime or size changes (cache stability).
import fs from "node:fs";
import { join } from "node:path";
import { DOCS_MAP_PATH, renderDocsMap } from "../docs.ts";

export class DocsMapCache {
  private key: string | undefined;
  private block = "";

  /** The block for this directory ("" without a map). Follows symlinks: a worktree may link mina/ from the main checkout. */
  read(cwd: string): string {
    const file = join(cwd, DOCS_MAP_PATH);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
      if (!st.isFile()) throw new Error("not a file");
    } catch {
      this.key = `none:${cwd}`;
      return (this.block = "");
    }
    const key = `${file}:${st.mtimeMs}:${st.size}`;
    if (key === this.key) return this.block;
    try {
      this.block = renderDocsMap(fs.readFileSync(file, "utf8"));
      this.key = key;
    } catch {
      this.key = undefined; // unreadable now: keep what was rendered, try again next turn
    }
    return this.block;
  }
}
