import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, lstatSync, readFileSync, readlinkSync, existsSync, readdirSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { setupHermesPlugin, hermesPluginState, parseHermesSetupArgs, resolveHermesHome } from "../../src/hermes-setup.ts";

let root: string;
let src: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clawmem-hermes-"));
  src = join(root, "src-hermes");
  home = join(root, "hermes-home");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "plugin.yaml"), "name: clawmem\nversion: 9.9.9\n");
  writeFileSync(join(src, "__init__.py"), "# plugin\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("setup hermes", () => {
  it("links a fresh install", () => {
    const r = setupHermesPlugin({ mode: "link", sourceDir: src, hermesHome: home });
    expect(r.action).toBe("linked");
    const target = join(home, "plugins", "clawmem");
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(resolve(readlinkSync(target))).toBe(resolve(src));
    expect(hermesPluginState(src, home)).toMatchObject({ kind: "linked", current: true });
  });

  it("is a no-op when already linked", () => {
    setupHermesPlugin({ mode: "link", sourceDir: src, hermesHome: home });
    expect(setupHermesPlugin({ mode: "link", sourceDir: src, hermesHome: home }).action).toBe("unchanged");
  });

  it("moves a stale copy aside and links", () => {
    const target = join(home, "plugins", "clawmem");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "plugin.yaml"), "name: clawmem\nversion: 0.0.1\n");
    expect(hermesPluginState(src, home)).toMatchObject({ kind: "copy", current: false });
    const r = setupHermesPlugin({ mode: "link", sourceDir: src, hermesHome: home });
    expect(r.action).toBe("linked");
    expect(r.backup && existsSync(r.backup)).toBe(true);
    // Hermes lists every directory under plugins/, so the old copy must not stay there.
    expect(readdirSync(join(home, "plugins"))).toEqual(["clawmem"]);
    expect(dirname(r.backup!)).toBe(home);
    expect(readFileSync(join(r.backup!, "plugin.yaml"), "utf-8")).toContain("0.0.1");
  });

  it("copy mode reports a matching copy as current", () => {
    expect(setupHermesPlugin({ mode: "copy", sourceDir: src, hermesHome: home }).action).toBe("copied");
    expect(hermesPluginState(src, home)).toMatchObject({ kind: "copy", current: true });
    expect(setupHermesPlugin({ mode: "copy", sourceDir: src, hermesHome: home }).action).toBe("unchanged");
  });

  it("detects a broken link and repairs it", () => {
    mkdirSync(join(home, "plugins"), { recursive: true });
    const gone = join(root, "gone");
    symlinkSync(gone, join(home, "plugins", "clawmem"), "dir");
    expect(hermesPluginState(src, home).kind).toBe("broken-link");
    expect(setupHermesPlugin({ mode: "link", sourceDir: src, hermesHome: home }).action).toBe("linked");
  });

  it("remove drops a link and leaves what it pointed at", () => {
    setupHermesPlugin({ mode: "link", sourceDir: src, hermesHome: home });
    const r = setupHermesPlugin({ mode: "remove", sourceDir: src, hermesHome: home });
    expect(r.action).toBe("removed");
    expect(r.backup).toBeUndefined();
    expect(hermesPluginState(src, home).kind).toBe("absent");
    expect(existsSync(join(src, "plugin.yaml"))).toBe(true);
  });

  it("remove moves a copy aside instead of deleting it", () => {
    setupHermesPlugin({ mode: "copy", sourceDir: src, hermesHome: home });
    writeFileSync(join(home, "plugins", "clawmem", "mine.py"), "# local change\n");
    const r = setupHermesPlugin({ mode: "remove", sourceDir: src, hermesHome: home });
    expect(hermesPluginState(src, home).kind).toBe("absent");
    expect(readFileSync(join(r.backup!, "mine.py"), "utf-8")).toBe("# local change\n");
  });

  it("a copy is current while it holds every shipped file unchanged; a file of the user's own does not matter", () => {
    setupHermesPlugin({ mode: "copy", sourceDir: src, hermesHome: home });
    const target = join(home, "plugins", "clawmem");
    writeFileSync(join(target, "mine.py"), "# local\n");
    expect(hermesPluginState(src, home)).toMatchObject({ kind: "copy", current: true });
    writeFileSync(join(target, "__init__.py"), "# older\n");
    expect(hermesPluginState(src, home)).toMatchObject({ kind: "copy", current: false });
    writeFileSync(join(target, "__init__.py"), "# plugin\n");
    mkdirSync(join(src, "sub"));
    writeFileSync(join(src, "sub", "new.py"), "# new in this version\n");
    expect(hermesPluginState(src, home)).toMatchObject({ kind: "copy", current: false });
  });

  it("a link that reaches this install through another link is this install", () => {
    const alias = join(root, "alias");
    symlinkSync(src, alias, "dir");
    mkdirSync(join(home, "plugins"), { recursive: true });
    symlinkSync(alias, join(home, "plugins", "clawmem"), "dir");
    expect(hermesPluginState(src, home)).toMatchObject({ kind: "linked", current: true });
  });

  it("a relative link counts from the folder it is in, also when plugins/ is a link itself", () => {
    const real = join(root, "elsewhere", "deep", "plugins");
    mkdirSync(real, { recursive: true });
    mkdirSync(home, { recursive: true });
    symlinkSync(real, join(home, "plugins"), "dir");
    symlinkSync("../../../src-hermes", join(real, "clawmem"), "dir"); // from elsewhere/deep/plugins, not from hermes-home/plugins
    expect(hermesPluginState(src, home)).toMatchObject({ kind: "linked", current: true, linkTo: resolve(src) });
    expect(setupHermesPlugin({ mode: "link", sourceDir: src, hermesHome: home }).action).toBe("unchanged");
  });

  it("without HERMES_HOME and HOME it uses the system's home, never a folder named ~", () => {
    const saved = { HERMES_HOME: process.env.HERMES_HOME, HOME: process.env.HOME };
    try {
      delete process.env.HERMES_HOME;
      process.env.HOME = home;
      expect(resolveHermesHome()).toBe(join(home, ".hermes"));
      delete process.env.HOME;
      let chosen = "";
      try { chosen = resolveHermesHome(); } catch (e) { expect((e as Error).message).toContain("no home directory is known"); }
      expect(chosen).not.toContain("~");
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it("reads its arguments, and refuses what it would have to guess", () => {
    expect(parseHermesSetupArgs([])).toEqual({ mode: "link" });
    expect(parseHermesSetupArgs(["--remove", "--hermes-home", "/h"])).toEqual({ mode: "remove", hermesHome: "/h" });
    expect(parseHermesSetupArgs(["--hermes-home=/h", "--copy"])).toEqual({ mode: "copy", hermesHome: "/h" });
    for (const bad of [["--hermes-home"], ["--hermes-home", "--remove"], ["--hermes-home="], ["--remove", "--hermes-home"], ["--copy", "--remove"], ["--link"], ["/h"]]) {
      expect(() => parseHermesSetupArgs(bad)).toThrow();
    }
  });
});
