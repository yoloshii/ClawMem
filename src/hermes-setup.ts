/**
 * `clawmem setup hermes` — install the Hermes MemoryProvider plugin.
 *
 * Default is a symlink from `$HERMES_HOME/plugins/clawmem` to this install's `src/hermes`, so an
 * upgrade of ClawMem (npm/bun global or a source checkout) reaches Hermes on its next restart with no
 * copy step. `--copy` keeps the previous copy-based install for setups that cannot follow symlinks.
 * An existing copy is moved aside (never deleted), before linking and on `--remove`. It goes to `$HERMES_HOME`, not
 * beside the plugin: Hermes lists every directory under `plugins/` whose name does not start with `_` or `.`, so a
 * backup there would show up as a second provider.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { isoNow } from "./clock.ts";

export type HermesSetupMode = "link" | "copy" | "remove";

export interface HermesSetupOptions {
  mode: HermesSetupMode;
  sourceDir: string;
  hermesHome?: string;
}

export interface HermesSetupResult {
  mode: HermesSetupMode;
  action: "linked" | "copied" | "unchanged" | "removed" | "absent";
  hermesHome: string;
  target: string;
  backup?: string;
  messages: string[];
}

export function resolveHermesHome(explicit?: string): string {
  const chosen = explicit || process.env.HERMES_HOME;
  if (chosen) return resolve(chosen);
  const home = process.env.HOME || homedir();
  if (!home) throw new Error("no home directory is known: give --hermes-home, or set HERMES_HOME");
  return join(resolve(home), ".hermes");
}

/** Every file this version ships is in `copy` with the same bytes. Files the copy holds on top do not matter. */
function copyIsCurrent(sourceDir: string, copy: string): boolean {
  return readdirSync(sourceDir).every(name => {
    if (name === "__pycache__" || name.startsWith(".")) return true;
    const from = join(sourceDir, name), to = join(copy, name);
    if (!existsSync(to)) return false;
    if (statSync(from).isDirectory()) return statSync(to).isDirectory() && copyIsCurrent(from, to);
    return statSync(to).isFile() && readFileSync(from).equals(readFileSync(to));
  });
}

export type HermesPluginState =
  | { kind: "absent"; target: string }
  | { kind: "linked"; target: string; linkTo: string; current: boolean }
  | { kind: "copy"; target: string; current: boolean }
  | { kind: "broken-link"; target: string; linkTo: string };

/** Read the command's arguments. An unknown one, or `--hermes-home` without a directory, is an error: guessing would
 * change (or remove) the plugin of another Hermes home than the one meant. */
export function parseHermesSetupArgs(args: string[]): { mode: HermesSetupMode; hermesHome?: string } {
  let mode: HermesSetupMode = "link";
  let hermesHome: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const inline = arg.startsWith("--hermes-home=") ? arg.slice("--hermes-home=".length) : undefined;
    if (arg === "--copy" || arg === "--remove") {
      if (mode !== "link") throw new Error("use one of --copy and --remove, once");
      mode = arg === "--copy" ? "copy" : "remove";
    } else if (arg === "--hermes-home" || inline !== undefined) {
      const value = inline ?? args[++i];
      if (!value || value.startsWith("--")) throw new Error("--hermes-home needs a directory");
      hermesHome = value;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return hermesHome === undefined ? { mode } : { mode, hermesHome };
}

/** What is installed at `$HERMES_HOME/plugins/clawmem`, and whether it matches `sourceDir`. */
export function hermesPluginState(sourceDir: string, hermesHome?: string): HermesPluginState {
  const target = join(resolveHermesHome(hermesHome), "plugins", "clawmem");
  let st;
  try { st = lstatSync(target); } catch { return { kind: "absent", target }; }
  if (st.isSymbolicLink()) {
    // A relative link counts from the folder it is really in: `plugins/` can be a link itself.
    const linkTo = resolve(realpathSync(dirname(target)), readlinkSync(target));
    if (!existsSync(target)) return { kind: "broken-link", target, linkTo };
    return { kind: "linked", target, linkTo, current: realpathSync(target) === realpathSync(sourceDir) };
  }
  let current = false;
  try { current = copyIsCurrent(sourceDir, target); } catch { /* unreadable copy → stale */ }
  return { kind: "copy", target, current };
}

export function setupHermesPlugin(opts: HermesSetupOptions): HermesSetupResult {
  const hermesHome = resolveHermesHome(opts.hermesHome);
  const pluginsDir = join(hermesHome, "plugins");
  const target = join(pluginsDir, "clawmem");
  const messages: string[] = [];
  const source = resolve(opts.sourceDir);
  if (opts.mode !== "remove" && !existsSync(join(source, "plugin.yaml"))) {
    throw new Error(`Hermes plugin source not found at ${source} (expected plugin.yaml)`);
  }
  const state = hermesPluginState(source, hermesHome);

  const moveAside = (): string => {
    const backup = join(hermesHome, `clawmem-plugin.bak-${isoNow().replace(/[:.]/g, "-")}`);
    renameSync(target, backup);
    messages.push(`Moved existing plugin aside: ${backup}`);
    return backup;
  };

  if (opts.mode === "remove") {
    if (state.kind === "absent") return { mode: opts.mode, action: "absent", hermesHome, target, messages: [`No Hermes plugin at ${target}`] };
    const kept = state.kind === "copy" ? moveAside() : undefined;
    if (state.kind !== "copy") unlinkSync(target);
    messages.push(`Removed Hermes plugin at ${target}`);
    return { mode: opts.mode, action: "removed", hermesHome, target, ...(kept ? { backup: kept } : {}), messages };
  }

  mkdirSync(pluginsDir, { recursive: true });
  let backup: string | undefined;

  if (opts.mode === "link") {
    if (state.kind === "linked" && state.current) {
      messages.push(`Hermes plugin already linked: ${target} → ${state.linkTo}`);
      return { mode: opts.mode, action: "unchanged", hermesHome, target, messages };
    }
    if (state.kind === "linked" || state.kind === "broken-link") unlinkSync(target);
    else if (state.kind === "copy") backup = moveAside();
    symlinkSync(source, target, "dir");
    messages.push(`Linked Hermes plugin: ${target} → ${source}`);
    return { mode: opts.mode, action: "linked", hermesHome, target, backup, messages };
  }

  // copy
  if (state.kind === "copy" && state.current) {
    messages.push(`Hermes plugin copy is current: ${target}`);
    return { mode: opts.mode, action: "unchanged", hermesHome, target, messages };
  }
  if (state.kind === "linked" || state.kind === "broken-link") unlinkSync(target);
  else if (state.kind === "copy") backup = moveAside();
  cpSync(source, target, { recursive: true, filter: src => !src.includes("__pycache__") });
  messages.push(`Copied Hermes plugin: ${source} → ${target}`);
  return { mode: opts.mode, action: "copied", hermesHome, target, backup, messages };
}
