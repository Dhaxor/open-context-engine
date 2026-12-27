import { isMap, isScalar, LineCounter, parseDocument } from "yaml";
import type { Reference } from "./service-map";

const identifier = /^[a-zA-Z_][\w.-]{0,99}$/;
function scalar(node: unknown) {
  if (isScalar(node) && !node.tag && typeof node.value === "string") return node.value;
  return undefined;
}

// Walk only direct fields along the OpenAPI paths we display. Never construct
// JavaScript objects from YAML, expand aliases or follow external references.
// Reject duplicate fields while visiting a mapping in one pass.
function fields(node: unknown) {
  const map = new Map<string, { offset: number; value: unknown }>();
  if (isMap(node) && !node.tag) {
    for (const pair of node.items) {
      const key = scalar(pair.key);
      const offset = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
      if (key === undefined || offset === undefined || key === "<<" || map.has(key))
        throw Error("Ambiguous OpenAPI mapping.");
      map.set(key, { offset, value: pair.value });
    }
  }
  return map;
}

function at(node: unknown, ...path: string[]) {
  for (const name of path) node = fields(node).get(name)?.value;
  return node;
}

export function contractReferences(
  text: string,
  json: boolean,
  localRoute: (route: string) => string | undefined,
  verbs: ReadonlySet<string>,
): Reference[] {
  // Keep the JSON grammar strict. Skip unrelated configuration files before
  // building a source tree. Each document is already limited by WorkspaceTools.
  if (json ? typeof JSON.parse(text)?.openapi !== "string" : !text.includes("openapi")) return [];
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, {
    lineCounter,
    schema: "failsafe",
    resolveKnownTags: false,
    uniqueKeys: false,
    prettyErrors: false,
  });
  if (doc.errors.length) throw Error("Invalid OpenAPI document.");
  const root = fields(doc.contents);
  if (!scalar(root.get("openapi")?.value)?.startsWith("3.")) return [];
  const schemas = fields(at(root.get("components")?.value, "schemas"));
  function schemaName(node: unknown) {
    const ref = scalar(at(node, "content", "application/json", "schema", "$ref"));
    const prefix = "#/components/schemas/";
    if (!ref?.startsWith(prefix)) return;
    const name = ref.slice(prefix.length);
    if (identifier.test(name) && schemas.has(name)) return name;
    return undefined;
  }
  const refs: Reference[] = [];
  for (const [key, path] of fields(root.get("paths")?.value)) {
    const route = localRoute(key);
    if (!route) continue;
    for (const [verb, operation] of fields(path.value)) {
      const method = verb.toUpperCase();
      if (!verbs.has(method) || !isMap(operation.value) || operation.value.tag) continue;
      const properties = fields(operation.value);
      const operationId = scalar(properties.get("operationId")?.value);
      const responses = fields(properties.get("responses")?.value);
      const codes = [...responses.keys()]
        .filter((c) => /^(?:[1-5](?:\d\d|XX)|default)$/.test(c))
        .sort()
        .slice(0, 12);
      const success = codes.find((c) => c.startsWith("2"));
      refs.push({
        role: "contract",
        method,
        route,
        line: lineCounter.linePos(operation.offset).line,
        operation: operationId && identifier.test(operationId) ? operationId : undefined,
        input: schemaName(properties.get("requestBody")?.value),
        output: success ? schemaName(responses.get(success)?.value) : undefined,
        codes,
      });
      if (refs.length > 100) return refs;
    }
  }
  return refs;
}
