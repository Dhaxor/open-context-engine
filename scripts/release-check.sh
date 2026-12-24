#!/usr/bin/env bash
# Rehearse a release: install the packed tarball exactly as a user would, into
# a throwaway prefix, and smoke-test the commands the website tells people to
# run. Tests prove the source works; this proves the PACKAGE works — missing
# files in `files`, a bin that points nowhere, or Studio assets left out of the
# tarball all pass the test suite and fail here.
#
#   npm run build && bash scripts/release-check.sh
#   bash scripts/release-check.sh some.tgz     # check a tarball you already have
#
# Runs as a new user: empty home folder, no API keys, none of the optional
# packages, and no way to reach the network. A developer's machine hides
# exactly that: 0.9.0 shipped with a first `oce index` that failed for everyone
# who did not already have the optional embeddings package.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
cleanup() {
  [ -z "${TRACE_PID:-}" ] || stop_trace
  # Give the killed trace server a beat to release its SQLite handles, or the
  # rm below loses a race with the OS on Windows and prints noise after a pass.
  sleep 1
  rm -rf "$WORK" 2>/dev/null || true
}
trap cleanup EXIT

step() { printf '\n\033[36m▸ %s\033[0m\n' "$1"; }
fail() { printf '\033[31m✗ %s\033[0m\n' "$1"; exit 1; }
pass() { printf '\033[32m✓ %s\033[0m\n' "$1"; }

if [ $# -gt 0 ]; then
  [ -f "$1" ] || fail "no such file: $1"
  TARBALL="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
  cd "$ROOT"
  step "use $TARBALL"
else
  cd "$ROOT"
  step "pack"
  TARBALL="$WORK/$(npm pack --silent --pack-destination "$WORK" 2>"$WORK/pack.log" | tail -1)" || { cat "$WORK/pack.log"; fail "npm pack failed"; }
  [ -f "$TARBALL" ] || fail "npm pack produced no tarball"
fi
VERSION="$(tar -xzOf "$TARBALL" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
pass "$(basename "$TARBALL") ($(du -h "$TARBALL" | cut -f1))"

step "tarball contents"
LISTING="$WORK/listing.txt"
tar -tzf "$TARBALL" > "$LISTING"
for required in \
  package/dist/cli/index.js \
  package/dist/index.js \
  package/dist/trace/server.js \
  package/dist/trace/tui/index.js \
  package/dist/trace/studio/index.html \
  package/dist/trace/studio/studio.js \
  package/dist/trace/studio/studio.css \
  package/README.md \
  package/LICENSE; do
  grep -qx "$required" "$LISTING" || fail "missing from tarball: ${required#package/}"
done
pass "entry points, Studio assets, README and LICENSE present"
for forbidden in '\.test\.js$' '^package/src/' '^package/desktop/' '^package/web/' '^package/business/' '^package/ee/' '\.map$'; do
  if grep -qE "$forbidden" "$LISTING"; then
    fail "tarball ships something it should not: $(grep -E "$forbidden" "$LISTING" | head -1)"
  fi
done
pass "no tests, sources, maps, or private directories"

step "install globally into a throwaway prefix"
PREFIX="$WORK/global"
npm install -g --prefix "$PREFIX" --silent "$TARBALL" >/dev/null 2>"$WORK/install.log" \
  || { cat "$WORK/install.log"; fail "npm install -g failed"; }
# POSIX prefixes expose the bin at $PREFIX/bin/oce; Windows npm puts the shim
# at the prefix root ($PREFIX/oce) next to oce.cmd.
OCE="$PREFIX/bin/oce"
[ -x "$OCE" ] || OCE="$PREFIX/oce"
[ -x "$OCE" ] || fail "no oce binary under $PREFIX"
pass "installed"

# Run as a new user would: no keys and no settings, in the environment or in the
# home folder (~/.open-context/config.json), and nothing beyond this machine.
NEW_HOME="$WORK/home"
mkdir -p "$NEW_HOME"
NATIVE_WORK="$(cd "$WORK" && { pwd -W 2>/dev/null || pwd; })" # Node on Windows needs C:/...
cat > "$WORK/offline.cjs" <<'EOF'
const { Socket } = require("net");
const { appendFileSync } = require("fs");
const { connect } = Socket.prototype;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = options && options.host;
  if (!host || /^(127\.|localhost$|::1$)/.test(host)) return connect.apply(this, args);
  appendFileSync(require("path").join(__dirname, "network.txt"), host + "\n");
  process.nextTick(() => this.destroy(new Error("release check: no network, tried " + host)));
  return this;
};
EOF
as_new_user() {
  env -u VOYAGE_API_KEY -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u GOOGLE_API_KEY \
      -u GEMINI_API_KEY -u GROQ_API_KEY -u CEREBRAS_API_KEY -u OPENROUTER_API_KEY \
      -u OCE_EMBEDDING_PROVIDER -u OCE_CONFIG_DIR -u OLLAMA_BASE_URL -u NODE_PATH \
      HOME="$NEW_HOME" USERPROFILE="$NATIVE_WORK/home" PATH="$(dirname "$OCE"):$PATH" \
      NODE_OPTIONS="--require \"$NATIVE_WORK/offline.cjs\"" NODE_NO_WARNINGS=1 "$@"
}
run_oce() { as_new_user "$OCE" "$@"; }
stop_trace() {
  [ -n "${TRACE_PID:-}" ] || return 0
  # On Windows `kill` ends the shell and leaves the server it started.
  if command -v taskkill >/dev/null 2>&1 && [ -r "/proc/$TRACE_PID/winpid" ]; then
    taskkill //T //F //PID "$(cat "/proc/$TRACE_PID/winpid")" >/dev/null 2>&1 || true
  fi
  kill "$TRACE_PID" 2>/dev/null || true
  TRACE_PID=""
}

step "oce --version"
GOT="$(run_oce --version)"
[ "$GOT" = "$VERSION" ] || fail "oce --version printed '$GOT', expected '$VERSION'"
pass "$GOT"

step "oce setup (no keys)"
run_oce setup > "$WORK/setup.txt" 2>&1 || fail "oce setup exited non-zero"
grep -q "Free options" "$WORK/setup.txt" || fail "oce setup did not list the free options"
pass "lists the free options"

new_workspace() {
  mkdir -p "$1/src"
  cat > "$1/src/config.ts" <<'EOF'
export function parseConfigFile(path: string): string[] {
  return path.split("/");
}
EOF
  cat > "$1/src/retry.ts" <<'EOF'
export async function retryWithBackoff<T>(fn: () => Promise<T>): Promise<T> {
  return fn();
}
EOF
}

step "quick start in a fresh workspace: oce index, oce search, no flags"
WS="$WORK/workspace"
new_workspace "$WS"
( cd "$WS" && run_oce index > "$WORK/index.txt" 2>&1 ) || { cat "$WORK/index.txt"; fail "oce index failed"; }
grep -q "Chunks: [1-9]" "$WORK/index.txt" || { cat "$WORK/index.txt"; fail "oce index produced no chunks"; }
if grep -q "Error\|    at " "$WORK/index.txt"; then cat "$WORK/index.txt"; fail "oce index printed an error or stack trace"; fi
pass "indexed ($(grep -o 'Chunks: [0-9]*' "$WORK/index.txt"))"
[ "$(grep -c "keyword search.*npm install -g @huggingface/transformers.*oce index" "$WORK/index.txt")" = "1" ] \
  || { cat "$WORK/index.txt"; fail "oce index did not say once that it uses keyword search and how to add semantic search"; }
pass "says it uses keyword search and how to add semantic search"
( cd "$WS" && run_oce search parseConfigFile > "$WORK/search.txt" 2>&1 ) || { cat "$WORK/search.txt"; fail "oce search failed"; }
grep -q "src/config.ts" "$WORK/search.txt" || { cat "$WORK/search.txt"; fail "oce search did not find the symbol"; }
pass "search finds parseConfigFile in src/config.ts"
# `oce ... | head` closes the pipe early, which Node reports as a crash.
( cd "$WS" && run_oce search parseConfigFile 2>"$WORK/pipe.txt" || true ) | true
if grep -q "EPIPE" "$WORK/pipe.txt"; then cat "$WORK/pipe.txt"; fail "oce search crashed when its reader went away"; fi
pass "stays quiet when the program it is piped into has gone"

step "an index built with -p none survives a plain search"
( cd "$WS" && run_oce index -p none && run_oce search parseConfigFile && run_oce status ) > "$WORK/survives.txt" 2>&1 \
  || { cat "$WORK/survives.txt"; fail "a command failed"; }
grep -q "index  *[1-9][0-9]* chunks" "$WORK/survives.txt" || { cat "$WORK/survives.txt"; fail "the index is gone"; }
pass "$(grep -o "[0-9]* chunks.*" "$WORK/survives.txt" | tail -1)"

step "oce mcp install, then the server it configured, in a fresh workspace"
MCP_WS="$WORK/mcp-workspace"
new_workspace "$MCP_WS"
( cd "$MCP_WS" && run_oce mcp install claude-code > "$WORK/mcp-install.txt" 2>&1 ) || { cat "$WORK/mcp-install.txt"; fail "oce mcp install failed"; }
as_new_user node "$ROOT/scripts/mcp-smoke.mjs" "$NATIVE_WORK/mcp-workspace" parseConfigFile src/config.ts > "$WORK/mcp.txt" 2>&1 \
  || { cat "$WORK/mcp.txt"; fail "the MCP server did not answer from its index"; }
pass "$(tail -1 "$WORK/mcp.txt")"

[ ! -e "$WORK/network.txt" ] || { sort -u "$WORK/network.txt"; fail "a first run tried to reach the network"; }
pass "none of it tried to reach the network"

step "oce trace serves Studio and the API"
PORT=$(( 20000 + RANDOM % 20000 ))
( cd "$WS" && run_oce trace -p ollama --headless --no-index --port "$PORT" > "$WORK/trace.txt" 2>&1 ) &
TRACE_PID=$!
for _ in $(seq 1 60); do
  curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -sf "http://127.0.0.1:$PORT/health" | grep -q '"ok":true' || { cat "$WORK/trace.txt"; fail "trace server never became healthy"; }
TOKEN="$(sed -n 's/.*#token=\([A-Za-z0-9_-]*\).*/\1/p' "$WORK/trace.txt" | head -1)"
[ -n "$TOKEN" ] || { cat "$WORK/trace.txt"; fail "trace did not print an access URL"; }
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/session")" = "401" ] \
  || fail "the API answered without a token"
curl -sf -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/api/session" | grep -q '"meta"' \
  || fail "the API did not answer with the token"
pass "healthy on :$PORT, token required, session reachable"
stop_trace

printf '\n\033[32mRelease check passed for @dhaxor/open-context@%s\033[0m\n' "$VERSION"
