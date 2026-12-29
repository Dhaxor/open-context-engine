#!/usr/bin/env bash
# Compile the real native clients and drive the production phone listener.
# No device, credentials, cloud model or live repository needed.
set -euo pipefail
cd "$(dirname "$0")/.."
test -f dist/trace/phone.js || { echo "Run npm run build first." >&2; exit 1; }
node mobile/theme.cjs --check
out=$(mktemp -d "${TMPDIR:-/tmp}/trace-mobile.XXXXXXXXXX")
trap 'rm -rf -- "$out"' EXIT
fetch_jar() {
  local name=$1 path=$2 sha=$3
  if [ -n "${TRACE_MOBILE_LIBS:-}" ]; then
    cp "$TRACE_MOBILE_LIBS/$name.jar" "$out/$name.jar"
  else
    curl --fail --silent --show-error --proto '=https' --retry 2 --max-time 60 \
      "https://repo.maven.apache.org/maven2/$path" -o "$out/$name.jar"
  fi
  local actual
  actual=$(node -e 'const fs=require("node:fs"),crypto=require("node:crypto");console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$out/$name.jar")
  [ "$actual" = "$sha" ] || { echo "Unexpected contents for $name.jar" >&2; exit 1; }
}
if [[ "${1:-both}" != swift ]]; then
  fetch_jar json org/json/json/20250107/json-20250107.jar 85d4c1ab192d3117fd02c7fff1ec0fe63ade45cf56def7fe950ef060cf06e99f
  fetch_jar zxing com/google/zxing/core/3.5.3/core-3.5.3.jar 8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82
  classpath="$out/json.jar:$out/zxing.jar:$out"
  javac --release 11 -cp "$classpath" -d "$out" \
    mobile/android/app/src/main/java/com/opencontextengine/trace/{Phone,QrCode}.java mobile/test/PhoneTest.java
  node mobile/test/listener.cjs java java "$classpath"
fi
if [[ "${1:-both}" != java ]]; then
  swiftc -swift-version 5 -o "$out/ios-protocol" mobile/ios/TracePhone/{TracePhone,PhoneController}.swift mobile/test/ProtocolTest.swift
  node mobile/test/listener.cjs swift "$out/ios-protocol"
fi
