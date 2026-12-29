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
  [ -n "${TRACE_PID:-}" ] && kill "$TRACE_PID" 2>/dev/null || true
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
  package/dist/cli/trace-login.js \
  package/dist/cli/login-entry.js \
  package/dist/cli/trace-service.js \
  package/dist/trace/server.js \
  package/dist/cli/studio-start.js \
  package/dist/cli/worker-client.js \
  package/dist/cli/worker-protocol.js \
  package/dist/cli/commands/environment.js \
  package/dist/cli/commands/worker.js \
  package/dist/cli/commands/sandbox.js \
  package/dist/core/inference-policy.js \
  package/dist/trace/acceptance.js \
  package/dist/trace/collaboration.js \
  package/dist/trace/engineering.js \
  package/dist/trace/model-readiness.js \
  package/dist/trace/skill-market.js \
  package/dist/trace/task-context.js \
  package/dist/trace/timeline.js \
  package/dist/trace/visual-review.js \
  package/dist/trace/check-plugins.js \
  package/dist/trace/graphql-map.js \
  package/dist/trace/graphql-fragments.js \
  package/dist/trace/grpc-map.js \
  package/dist/trace/observer.js \
  package/dist/trace/observer.d.ts \
  package/dist/trace/observer-access.js \
  package/dist/trace/scoped-observer.js \
  package/dist/trace/scoped-observer.d.ts \
  package/dist/trace/tui/index.js \
  package/dist/trace/studio/index.html \
  package/dist/trace/studio/studio.js \
  package/dist/trace/studio/phone.html \
  package/dist/trace/studio/review.html \
  package/dist/trace/studio/live.html \
  package/dist/trace/studio/studio.css \
  package/dist/trace/studio/editor.js \
  package/dist/trace/studio/editor.css \
  package/dist/trace/studio/editor.worker.js \
  package/dist/trace/studio/THIRD-PARTY.txt \
  package/README.md \
  package/TRACE-6.md \
  package/examples/trace-market.json \
  package/LICENSE; do
  grep -qx "$required" "$LISTING" || fail "missing from tarball: ${required#package/}"
done
pass "entry points, Studio assets, Trace guide, sample catalog, README and LICENSE present"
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
  ${EXEC:-} env -u VOYAGE_API_KEY -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u GOOGLE_API_KEY \
      -u GEMINI_API_KEY -u GROQ_API_KEY -u CEREBRAS_API_KEY -u OPENROUTER_API_KEY \
      -u OCE_EMBEDDING_PROVIDER -u OCE_CONFIG_DIR -u OLLAMA_BASE_URL -u NODE_PATH \
      HOME="$NEW_HOME" USERPROFILE="$NATIVE_WORK/home" PATH="$(dirname "$OCE"):$PATH" \
      NODE_OPTIONS="--require \"$NATIVE_WORK/offline.cjs\"" NODE_NO_WARNINGS=1 "$@"
}
run_oce() { as_new_user "$OCE" "$@"; }

step "oce --version"
GOT="$(run_oce --version)"
[ "$GOT" = "$VERSION" ] || fail "oce --version printed '$GOT', expected '$VERSION'"
pass "$GOT"

step "oce setup (no keys)"
run_oce setup > "$WORK/setup.txt" 2>&1 || fail "oce setup exited non-zero"
grep -q "Free options" "$WORK/setup.txt" || fail "oce setup did not list the free options"
pass "lists the free options"

step "worker preflight, environment drift and the saved local-only policy"
as_new_user node -e 'const path=require("node:path");require("node:assert/strict").equal(path.resolve(require("node:os").homedir()),path.resolve(process.argv[1]))' "$NATIVE_WORK/home" || fail "test home is not isolated"
PROBE_WS="$WORK/preflight"
mkdir "$PROBE_WS"
(
  cd "$PROBE_WS" || exit 1
  set -e
  run_oce worker --help > "$WORK/worker.txt"
  grep -q -- "--ssh" "$WORK/worker.txt"
  run_oce sandbox --help > "$WORK/sandbox.txt"
  echo '{"name":"fixture","version":"1.0.0"}' > package.json
  run_oce environment --save "$NATIVE_WORK/env.json"
  run_oce environment --compare "$NATIVE_WORK/env.json"
  echo '{"name":"fixture","version":"1.0.1"}' > package.json
  if run_oce environment --compare "$NATIVE_WORK/env.json" > "$WORK/drift.txt" 2>&1; then
    fail "changed dependencies passed worker preflight"
  fi
  grep -q 'package.json' "$WORK/drift.txt"
  run_oce setup --zero-cost --llm-model qwen3:0.6b
  if run_oce agent --no-index --print "Not sent" -p openai > "$WORK/blocked.txt" 2>&1; then
    fail "a fresh process ignored the saved local-only policy"
  fi
  grep -qi 'zero-cost' "$WORK/blocked.txt"
  run_oce setup --allow-paid
)
pass "packed CLI detected drift and refused a hosted provider without a network call"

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
cat > "$WS/src/billing.py" <<'EOF'
from fastapi import APIRouter
billing = APIRouter(prefix="/billing")
@billing.get("/invoices")
def invoices(): pass
EOF
cat > "$WS/src/invoices.yaml" <<'EOF'
openapi: 3.1.0
paths:
  /billing/invoices:
    get: {operationId: listInvoices, responses: {'200': {description: ok}}}
EOF
echo 'fetch("/billing/invoices");' > "$WS/src/invoices.ts"
cat > "$WS/src/board.graphql" <<'EOF'
#import "./queue.gql"
query Board {
  ...Queue
}
EOF
cat > "$WS/src/queue.gql" <<'EOF'
fragment Queue on Query {
  upcomingJobs
}
type Query { upcomingJobs: [ID!]! }
EOF
echo 'export const resolvers = { Query: { upcomingJobs: list } };' > "$WS/src/resolvers.ts"
cat > "$WS/src/jobs.proto" <<'EOF'
syntax = "proto3";
package test.v1;
service Queue { rpc Watch (Query) returns (stream Result); }
message Query { string id = 1; }
message Result { bool done = 1; }
EOF
echo 'client.makeServerStreamRequest("/test.v1.Queue/Watch", serialize, deserialize, request);' > "$WS/src/client.ts"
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
as_new_user git -C "$WS" init -q
node - "$ROOT/examples/trace-plugins.json" "$ROOT/examples/trace-market.json" "$WORK/catalog.json" <<'NODE'
const fs=require("node:fs");
const [legacy,combined,output]=process.argv.slice(2);
const read=p=>JSON.parse(fs.readFileSync(p,"utf8"));
const catalog=read(combined);
catalog.plugins.push(...read(legacy).plugins);
fs.writeFileSync(output,JSON.stringify(catalog),{flag:"wx"});
NODE
PORT=$(( 20000 + RANDOM % 20000 ))
# exec, so that $! is the server: on Windows, killing a shell leaves its children.
( cd "$WS" && EXEC=exec run_oce trace -p ollama --headless --no-index --plugin-catalog "$NATIVE_WORK/catalog.json" --port "$PORT" > "$WORK/trace.txt" 2>&1 ) &
TRACE_PID=$!
for _ in $(seq 1 60); do
  curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -sf "http://127.0.0.1:$PORT/health" | grep -q '"ok":true' || { sed -E 's/#token=[^ ]+/#token=[omitted]/g' "$WORK/trace.txt"; fail "trace server never became healthy"; }
TOKEN="$(sed -n 's/.*#token=\([A-Za-z0-9_-]*\).*/\1/p' "$WORK/trace.txt" | head -1)"
[ -n "$TOKEN" ] || { sed -E 's/#token=[^ ]+/#token=[omitted]/g' "$WORK/trace.txt"; fail "trace did not print an access URL"; }
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/session")" = "401" ] \
  || fail "the API answered without a token"
curl -sf -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/api/session" | grep -q '"meta"' \
  || fail "the API did not answer with the token"
pass "healthy on :$PORT, token required, session reachable"

step "installed Trace observer follows the CLI session"
node - "$PREFIX" "$PORT" "$WORK/trace.txt" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const [prefix, port, log] = process.argv.slice(2);
const packageRoot = path.join(prefix, process.platform === "win32" ? "" : "lib", "node_modules", "@dhaxor", "open-context");
const { TraceObserver, observeTrace } = require(packageRoot);
const token = fs.readFileSync(log, "utf8").match(/#token=([A-Za-z0-9_-]+)/)[1];
(async () => {
  const scan = async protocol => fetch("http://127.0.0.1:"+port+"/api/workspace", {
    method:"POST",redirect:"error",signal:AbortSignal.timeout(15000),
    headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
    body:JSON.stringify({action:"services",protocol})
  }).then(response=>{
    assert.equal(response.status,200);
    return response.json();
  });
  const http=await scan("http");
  assert.equal(http.skipped+http.stale,0);
  const route=http.endpoints.find(r=>r.method==="GET" && r.route==="/billing/invoices");
  assert.equal(route.roles,3);
  assert.equal(route.ambiguous,false);
  const contract=route.sites.find(s=>s.role==="contract");
  assert.equal(contract.operation,"listInvoices");
  assert.equal(contract.line,4);
  const handler=route.sites.find(s=>s.role==="handler");
  assert.equal(handler.operation,"invoices");
  assert.equal(handler.line,3);
  console.log("Installed CLI matched a TypeScript client, YAML operation and Python handler offline.");
  const graph=await scan("graphql");
  assert.equal(graph.skipped+graph.stale+graph.fragmentGaps,0);
  assert.equal(graph.endpoints.length,1);
  assert.equal(graph.endpoints[0].roles,3);
  const client=graph.endpoints[0].sites.find(s=>s.role==="client");
  assert.equal(client.route,"upcomingJobs");
  assert.equal(client.operation,"Board");
  assert.equal(client.file,"src/queue.gql");
  assert.equal(client.line,2);
  assert.equal(client.via[0].file,"src/board.graphql");
  assert.equal(client.via[0].fragment,"Queue");
  assert.equal(client.via[0].line,3);
  console.log("Installed CLI traced an imported GraphQL selection to its field, schema and resolver.");
  const rpc=await scan("grpc");
  assert.equal(rpc.skipped,0);
  assert.equal(rpc.endpoints[0].route,"/test.v1.Queue/Watch");
  assert.equal(rpc.endpoints[0].roles,2);
  assert.equal(rpc.endpoints[0].mismatch,false);
  assert.equal(rpc.endpoints[0].sites.find(s=>s.role==="contract").line,3);
  console.log("Installed CLI matched a gRPC client and streaming contract offline.");
  const observer = new TraceObserver({port:Number(port),token});
  const signal = AbortSignal.timeout(15000);
  const response = await fetch("http://127.0.0.1:"+port+"/api/workspace", {
    method:"POST", redirect:"error", signal,
    headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
    body:JSON.stringify({action:"plugins"})
  });
  assert.equal(response.status,200);
  const {catalog,installed,warning} = await response.json();
  assert.equal(warning,undefined);
  assert.deepEqual(installed,[]);
  assert(catalog.some(p=>p.source==="bundled" && p.manifest.id==="test-companion"));
  assert.deepEqual(catalog.find(p=>p.source==="bundled" && p.manifest.id==="source-syntax").permissions, ["syntax"]);
  assert.deepEqual(catalog.find(p=>p.source==="local" && p.manifest.id==="release-review").permissions,
    ["additions","paths","summary"]);
  assert(catalog.some(p=>p.source==="local" && p.manifest.id==="release-notes-guard"));
  const skills = await fetch("http://127.0.0.1:"+port+"/api/workspace", {
    method:"POST", redirect:"error", signal,
    headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
    body:JSON.stringify({action:"skills"})
  });
  assert.equal(skills.status,200);
  const textSkills=await skills.json();
  assert.equal(textSkills.warning,undefined);
  assert.deepEqual(textSkills.installed,[]);
  assert(textSkills.catalog.some(s=>s.source==="bundled"));
  assert(textSkills.catalog.some(s=>s.source==="local" && s.id==="team-contracts"));
  console.log("Bundled and local checks and skills discovered with no automatic installation.");
  const {syntaxEvidence} = require(path.join(packageRoot,"dist/trace/syntax-evidence.js"));
  const badSources = ["broken.js","broken.ts","broken.tsx","broken.py"];
  const blobs = new Map();
  const raw = badSources.map((file,i)=>{
    const oid=String(i+1).repeat(40);
    blobs.set(oid, file.endsWith(".py") ? "def invalid(:\n  pass" : "const invalid = ;");
    return ":000000 100644 " + "0".repeat(40) + " " + oid + " A\0" + file + "\0";
  }).join("");
  const parsed = await syntaxEvidence(raw, async ([cmd,kind,oid])=>{
    assert.equal(cmd,"cat-file");
    const text = blobs.get(oid);
    return kind === "-s" ? String(Buffer.byteLength(text)) : text;
  }, () => true);
  assert.deepEqual(parsed.errors, badSources.map(file=>({file,line:1})));
  console.log("Installed Source syntax recognized invalid JS, TS, TSX and Python.");
  const summary = await observer.overview(signal);
  assert(!("tasks" in summary));
  const id = summary.sessions.find(s => s.active).id;
  const access = async change => {
    const response = await fetch("http://127.0.0.1:"+port+"/api/workspace", {
      method:"POST", redirect:"error", signal,
      headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      body:JSON.stringify({action:"observer",change})
    });
    assert.equal(response.status,200);
    return response.json();
  };
  const invite = await access({op:"listen",session:id});
  const feed = observeTrace({port:invite.port,name:"Package check",scopes:["usage","tools"],signal});
  try {
    const request = (await feed.next()).value;
    const pending = await access();
    assert.equal(pending.state,"pending");
    assert.equal(request.code,pending.code);
    const consent = await access({op:"approve",ticket:pending.ticket,shared:["usage"],minutes:5});
    assert.deepEqual((await feed.next()).value.scopes,["usage"]);
    assert.equal((await feed.next()).value.type,"status");
    await access({op:"stop",ticket:consent.ticket});
    assert.deepEqual((await feed.next()).value,{type:"closed",reason:"revoked"});
  } finally { await feed.return(); }
  console.log("Scoped SDK installed, approved, connected and revoked.");
  const {meta,cursor} = await observer.session(id,signal);
  assert.equal(meta.id,id);
  const page = await observer.since(id,cursor,signal);
  assert(page.cursor >= cursor);
  assert(Array.isArray(await observer.checkpoints(id,signal)));
  const stream = observer.events(id,{signal});
  try {
    const {value} = await stream.next();
    assert.equal(value.seq,0);
    assert.equal(value.sessionId,id);
    assert.equal(value.event.type,"session");
  } finally { await stream.return(); }
})().catch(err=>{ console.error(err.message); process.exitCode=1; });
NODE
pass "observer imported from tarball, read state and received a live snapshot"
kill "$TRACE_PID" 2>/dev/null || true
TRACE_PID=""

printf '\n\033[32mRelease check passed for @dhaxor/open-context@%s\033[0m\n' "$VERSION"
