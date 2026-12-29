#!/usr/bin/env bash
# Release checklist (docs/contributing.md): the sqlite-vec installer check, on the release's complete manifest.
# Usage: scripts/check-sqlite-vec-install.sh <empty scratch dir> [repo dir; default: this script's repository]
#  (i)   lockfile-only resolution of package.json with npm AND Bun puts the wrapper and all five platform packages at
#        the range's FIRST (newest) build;
#  (ii)  for EVERY build the range admits: real installs of a package packed from the COMPLETE package.json (every
#        dependency field kept, sqlite-vec pinned to that build; name, files, bin and scripts replaced so it carries
#        only the probe) — as a dependency of a scratch project (npm, Bun hoisted, Bun isolated) and globally
#        (`npm install -g --prefix`, `bun add -g` under a scratch BUN_INSTALL), all --ignore-scripts. The probe runs
#        from the INSTALLED package's directory under every Bun and Node; the installed wrapper's OWN
#        getLoadablePath() (path and stat, never load()) must find the binary at the wrapper's version;
#  (iii) package.json declares no sqlite-vec platform package;
#  (iv)  bun.lock holds the wrapper and all five platform packages at one admitted version.
# Fail-closed: a missing tool, an unreadable or empty input, a failed install or a check that never ran is a FAIL; the
# run ends by comparing its PASS count with the full matrix. Each install is deleted after its checks; npm's and Bun's
# caches live under the scratch dir. Needs npm, Bun, Node, python3, timeout and the npm registry.
# Extra Bun binaries to cover: EXTRA_BUNS="/path/a /path/b". Exits non-zero on any FAIL; any FAIL blocks the release.
set -u
[ $# -ge 1 ] || { echo "usage: $0 <empty scratch dir> [repo dir]"; exit 2; }
M=$1; HERE=$(cd "$(dirname "$0")" && pwd); REPO=${2:-$(cd "$HERE/.." && pwd)}; BUNS="bun ${EXTRA_BUNS:-}"
mkdir -p "$M"; [ -z "$(ls -A "$M")" ] || { echo "refusing: $M is not empty"; exit 2; }
M=$(cd "$M" && pwd)
fail=0; passes=0; ok() { echo "PASS $*"; passes=$((passes+1)); }; bad() { echo "FAIL $*"; fail=1; }
finish() { # the verdict: no FAIL, and every check of the matrix ran
  if [ $fail -eq 0 ] && [ "$passes" -eq "${expected:--1}" ]; then echo "SQLITE-VEC INSTALLER CHECK: PASS ($passes of ${expected} checks)"; exit 0; fi
  echo "SQLITE-VEC INSTALLER CHECK: FAIL ($passes PASS of ${expected:-an unknown number of} checks)"; exit 1
}
for t in npm node python3 timeout $BUNS; do command -v "$t" >/dev/null 2>&1 || { bad "prerequisite missing: $t"; finish; }; done
export npm_config_cache=$M/cache-npm npm_config_update_notifier=false
bunix() { local k=0 b; for b in $BUNS; do k=$((k+1)); [ "$b" = "$1" ] && { echo $k; return; }; done; } # cache dir per Bun
drop() { case "$1" in "$M"/?*) rm -rf -- "$1";; *) echo "refusing to delete $1"; exit 2;; esac; }
PLATFORMS="darwin-arm64 darwin-x64 linux-arm64 linux-x64 windows-x64"
# entries <name@version lines on stdin> <want version or "admitted"> → a verdict line; exit 0 when complete and at one wanted version
entries() { python3 -c '
import sys
want, builds, plats = sys.argv[1], sys.argv[2].split(), sys.argv[3].split()
ents = {tuple(l.strip().rsplit("@", 1)) for l in sys.stdin if l.strip()}
names, vers = {n for n, _ in ents}, {v for _, v in ents}
need = {"sqlite-vec"} | {"sqlite-vec-" + p for p in plats}
why = [w for w, bad in (("missing " + ",".join(sorted(need - names)), need - names), ("unexpected " + ",".join(sorted(names - need)), names - need),
       ("more than one version", len(vers) > 1),
       ("not at an admitted build" if want == "admitted" else "not at " + want, not (vers <= set(builds) if want == "admitted" else vers == {want}))) if bad]
print(("" if not why else "WRONG (" + "; ".join(why) + ") ") + "names=" + ",".join(sorted(names)) + " versions=" + ",".join(sorted(vers)))
sys.exit(1 if why else 0)' "$1" "$BUILDS" "$PLATFORMS"; }

RANGE=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['dependencies']['sqlite-vec'])" "$REPO/package.json" 2>/dev/null)
FIRST=$(echo "$RANGE" | sed -E 's/^ *([^ |]+).*/\1/')
BUILDS=$(echo "$RANGE" | tr '|' '\n' | sed -E 's/^ +//; s/ +$//' | grep -v '^$')
nbuild=$(echo $BUILDS | wc -w); nb=$(echo $BUNS | wc -w)
echo "range: $RANGE  first: $FIRST  admitted: $(echo $BUILDS)  buns: $BUNS"
exact='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
[ -n "$RANGE" ] && [ "$nbuild" -ge 1 ] && [ "$FIRST" = "$(echo "$BUILDS" | head -1)" ] && [ -z "$(echo "$BUILDS" | grep -vE "$exact")" ] \
  || { bad "package.json's sqlite-vec range is missing or not a list of exact versions: '$RANGE'"; finish; }
expected=$(( 2 + (1 + nb) + nbuild * (2 + 3 * nb) * (nb + 1) ))
echo "matrix: $expected checks ($nbuild builds, $nb Bun binaries + Node)"

# (iii)
if DIRECT=$(python3 -c "import json,sys;d=json.load(open(sys.argv[1]));print(' '.join(k for s in ('dependencies','optionalDependencies','devDependencies','peerDependencies') for k in d.get(s,{}) if k.startswith('sqlite-vec-')))" "$REPO/package.json"); then
  [ -z "$DIRECT" ] && ok "(iii) no direct sqlite-vec platform package" || bad "(iii) direct platform packages: $DIRECT"
else bad "(iii) package.json unreadable"; fi

# (iv)
LOCK=$(grep -oE '"sqlite-vec(-[a-z0-9-]+)?@[^"]+"' "$REPO/bun.lock" 2>/dev/null | tr -d '"' | sort -u)
V=$(echo "$LOCK" | entries admitted) && ok "(iv) bun.lock: $V" || bad "(iv) bun.lock: $V"

# (i) lockfile-only resolution from package.json alone (no lockfile)
i=0; for tool in npm $BUNS; do i=$((i+1)); d=$M/resolve-$i; mkdir -p "$d"; cp "$REPO/package.json" "$d/package.json"
  if [ "$tool" = npm ]; then (cd "$d" && timeout 300 npm install --package-lock-only --ignore-scripts --no-audit --no-fund >install.log 2>&1); rc=$?
    E=$(python3 -c "import json,sys;p=json.load(open(sys.argv[1]))['packages'];[print(k.split('node_modules/')[-1]+'@'+v['version']) for k,v in p.items() if k.split('node_modules/')[-1].startswith('sqlite-vec')]" "$d/package-lock.json" 2>/dev/null)
  else (cd "$d" && BUN_INSTALL_CACHE_DIR=$M/cache-bun$(bunix "$tool") timeout 300 "$tool" install --lockfile-only --ignore-scripts >install.log 2>&1); rc=$?
    E=$(grep -oE '"sqlite-vec(-[a-z0-9-]+)?@[^"]+"' "$d/bun.lock" 2>/dev/null | tr -d '"' | sort -u)
  fi
  tv=$([ "$tool" = npm ] && npm --version || "$tool" --version)
  V=$(echo "$E" | entries "$FIRST"); vrc=$?
  [ $rc -eq 0 ] && [ $vrc -eq 0 ] && ok "(i) $tool ($tv) lockfile-only resolution: $V" || bad "(i) $tool ($tv) lockfile-only resolution (exit $rc): $V (want all at $FIRST)"
  drop "$d"
done

probe() { # <dir>: write probe.mjs, which asks the INSTALLED sqlite-vec wrapper's own getLoadablePath() where its binary
  # is (path and stat only — never load()), reads the versions of the wrapper and of the binary package it found, and
  # prints one JSON line. It lives here, not as a .mjs under scripts/, which the O1 seam audit type-checks.
  cat > "$1/probe.mjs" <<'EOF'
import { getLoadablePath } from "sqlite-vec";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const out = {};
try { const w = fileURLToPath(import.meta.resolve("sqlite-vec")); out.wrapper = JSON.parse(readFileSync(join(dirname(w), "package.json"), "utf8")).version; } catch (e) { out.wrapper = "ERR " + String(e.message).slice(0, 60); }
try { const p = getLoadablePath(); out.exists = existsSync(p); const pj = join(dirname(p), "package.json"); out.binary = existsSync(pj) ? JSON.parse(readFileSync(pj, "utf8")).version : null; out.at = p.replace(process.cwd() + "/", ""); }
catch (e) { out.error = String(e.message).slice(0, 90); }
console.log(JSON.stringify(out));
EOF
}
check() { # <label> <installed package dir> <want version>: run the probe there under every Bun and Node
  local rt out rc
  for rt in $BUNS node; do
    out=$(cd "$2" && timeout 30 "$rt" probe.mjs 2>&1); rc=$?; out=$(printf '%s\n' "$out" | tail -1)   # the RUNTIME's status, not tail's
    [ $rc -eq 0 ] && echo "$out" | python3 -c "import json,sys;r=json.loads(sys.stdin.read());sys.exit(0 if r.get('exists') is True and r.get('binary')==r.get('wrapper')=='$3' else 1)" 2>/dev/null \
      && ok "(ii) $3 $1 $rt: $out" || bad "(ii) $3 $1 $rt (exit $rc): $out"; done
}
installed() { # <label> <rc> <log> <installed package dir> <want version>: check an install that succeeded, else FAIL
  if [ "$2" -eq 0 ] && [ -f "$4/probe.mjs" ]; then check "$1" "$4" "$5"
  else bad "(ii) $5 $1: install failed (exit $2)"; tail -5 "$3" | sed 's/^/    /'; fi
}
PKG=clawmem-vecprobe
# (ii) real installs of every admitted build, each checked through its own wrapper's loader
for v in $BUILDS; do s=$(echo "$v" | tr -c 'a-z0-9' '_')
  P=$M/pkg-$s; mkdir -p "$P"
  python3 - "$REPO/package.json" "$v" "$PKG" > "$P/package.json" <<'EOF' || { bad "(ii) $v: cannot write the probe package's manifest"; continue; }
import json, sys
d = json.load(open(sys.argv[1]))
d["dependencies"]["sqlite-vec"] = sys.argv[2]   # the build under test; every other dependency field is kept
d["name"], d["files"] = sys.argv[3], ["probe.mjs"]
for k in ("bin", "scripts", "main", "exports", "module", "types"): d.pop(k, None)
print(json.dumps(d, indent=1))
EOF
  probe "$P"; (cd "$P" && npm pack --ignore-scripts --silent >pack.log 2>&1); TGZ=$(ls "$P"/*.tgz 2>/dev/null | head -1)
  [ -n "$TGZ" ] || { bad "(ii) $v: npm pack failed"; continue; }
  for BUNX in npm $BUNS; do k=$(bunix "$BUNX")
    for L in npm bun-hoisted bun-isolated; do
      { [ "$BUNX" = npm ] && [ $L = npm ]; } || { [ "$BUNX" != npm ] && [ $L != npm ]; } || continue
      d=$M/install-$s-$L-${k:-0}; mkdir -p "$d"
      printf '{"name":"consumer","version":"0.0.0","private":true,"dependencies":{"%s":"file:%s"}}\n' "$PKG" "$TGZ" > "$d/package.json"
      case $L in npm) (cd "$d" && timeout 900 npm install --ignore-scripts --no-audit --no-fund >install.log 2>&1);;
                 bun-hoisted) (cd "$d" && BUN_INSTALL_CACHE_DIR=$M/cache-bun$k timeout 900 "$BUNX" install --ignore-scripts --linker hoisted >install.log 2>&1);;
                 bun-isolated) (cd "$d" && BUN_INSTALL_CACHE_DIR=$M/cache-bun$k timeout 900 "$BUNX" install --ignore-scripts --linker isolated >install.log 2>&1);; esac
      rc=$?; [ -n "${SIZE_LOG:-}" ] && du -sm "$d" >> "$SIZE_LOG"
      installed "$L${k:+(bun#$k)}" $rc "$d/install.log" "$d/node_modules/$PKG" "$v"
      drop "$d"; done; done
  G=$M/g-npm-$s; mkdir -p "$G"; timeout 900 npm install -g --prefix "$G" --ignore-scripts --no-audit --no-fund "$TGZ" >"$M/g-npm-$s.log" 2>&1; rc=$?
  [ -n "${SIZE_LOG:-}" ] && du -sm "$G" >> "$SIZE_LOG"
  installed "global npm -g" $rc "$M/g-npm-$s.log" "$G/lib/node_modules/$PKG" "$v"; drop "$G"
  for BUNX in $BUNS; do k=$(bunix "$BUNX"); B=$M/g-bun$k-$s; mkdir -p "$B"
    BUN_INSTALL=$B BUN_INSTALL_CACHE_DIR=$M/cache-bun$k timeout 900 "$BUNX" add -g --ignore-scripts "$TGZ" >"$M/g-bun$k-$s.log" 2>&1; rc=$?
    [ -n "${SIZE_LOG:-}" ] && du -sm "$B" >> "$SIZE_LOG"
    installed "global bun add -g (bun#$k)" $rc "$M/g-bun$k-$s.log" "$B/install/global/node_modules/$PKG" "$v"; drop "$B"; done
  drop "$P"
done
finish
