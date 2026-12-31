import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/collections.ts";

/** The config is parsed once per text. Nothing of that may show. */
let before: string | undefined, dirs: string[];
const use = (text: string, dir = mkdtempSync(join(tmpdir(), "clawmem-config-"))) => {
  dirs.push(dir);
  writeFileSync(join(dir, "config.yaml"), text);
  process.env.CLAWMEM_CONFIG_DIR = dir;
  return dir;
};
const named = (name: string) => `collections:\n  ${name}:\n    path: /tmp/${name}\n    pattern: "**/*.md"\n`;
beforeEach(() => { before = process.env.CLAWMEM_CONFIG_DIR; dirs = []; });
afterEach(() => { process.env.CLAWMEM_CONFIG_DIR = before; for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

it("an edit of config.yaml is seen by the next read, also one of the same length", () => {
  const dir = use(named("aaa"));
  expect(Object.keys(loadConfig().collections)).toEqual(["aaa"]);
  use(named("bbb"), dir);
  expect(Object.keys(loadConfig().collections)).toEqual(["bbb"]);
});
it("what a caller changes in its copy reaches nobody else", () => {
  use(named("aaa"));
  const mine = loadConfig();
  mine.collections.aaa!.path = "/elsewhere";
  mine.collections.extra = { path: "/x", pattern: "*" };
  expect(loadConfig().collections).toEqual({ aaa: { path: "/tmp/aaa", pattern: "**/*.md" } });
});
it("a text that cannot be parsed is refused every time, and forgotten when it is repaired", () => {
  const dir = use("collections: [");
  expect(() => loadConfig()).toThrow("Failed to parse");
  expect(() => loadConfig()).toThrow("Failed to parse");
  use(named("aaa"), dir);
  expect(Object.keys(loadConfig().collections)).toEqual(["aaa"]);
});
