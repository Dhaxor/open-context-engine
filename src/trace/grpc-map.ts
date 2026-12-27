import { parse, tokenize } from "protobufjs";
import type { Node } from "web-tree-sitter";
import type { ParserPool } from "../core/ast-graph-shared";
import { bindings, members } from "./generated-map";
import type { Reference } from "./service-map";

const serviceName = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;
const methodName = /^[A-Za-z_]\w*$/;
const shapes = ["Unary", "Client streaming", "Server streaming", "Bidirectional streaming"] as const;
const jsCalls = [
  "makeUnaryRequest",
  "makeClientStreamRequest",
  "makeServerStreamRequest",
  "makeBidiStreamRequest",
];
const pythonCalls = ["unary_unary", "stream_unary", "unary_stream", "stream_stream"];

function validPath(route: string) {
  const parts = route.split("/");
  return (
    route.length <= 256 &&
    parts.length === 3 &&
    !parts[0] &&
    serviceName.test(parts[1]) &&
    methodName.test(parts[2])
  );
}

// Parse one document only. No loading imports, resolving external names,
// compiling message code, reading options into evidence or contacting peers.
// Protobuf reflection records types but not source positions. Its tokenizer
// provides line numbers, respecting comments, quoted strings and option blocks.
function contracts(text: string) {
  if (text.length > 128 * 1024) throw Error("Large protobuf document.");
  const doc = parse(text);
  const tokens = tokenize(text, false);
  let depth = 0,
    service = "";
  const result: Reference[] = [];
  for (let token = tokens.next(); token !== null && result.length <= 100; token = tokens.next()) {
    if (token === '"' || token === "'") {
      tokens.next();
      tokens.skip(token);
    } else if (token === "{") depth++;
    else if (token === "}") {
      if (--depth === 0) service = "";
    } else if (depth === 0 && token === "service") {
      const name = tokens.next();
      if (!name || !methodName.test(name) || tokens.peek() !== "{")
        throw Error("Unsupported service declaration.");
      service = (doc.package ? doc.package + "." : "") + name;
    } else if (depth === 1 && service && token === "rpc") {
      const line = tokens.line;
      const name = tokens.next();
      if (!name || tokens.peek() !== "(") throw Error("Unsupported RPC declaration.");
      const route = "/" + service + "/" + name;
      if (!validPath(route)) continue;
      const owner = doc.root.lookupService(service);
      const rpc = owner.methods[name];
      if (!rpc || owner.fullName !== "." + service) throw Error("Invalid method reference.");
      const shape = Number(!!rpc.requestStream) + 2 * Number(!!rpc.responseStream);
      result.push({
        role: "contract",
        route,
        method: "RPC",
        line,
        operation: shapes[shape],
        input: rpc.requestType.slice(0, 256),
        output: rpc.responseType.slice(0, 256),
      });
    }
  }
  return result;
}

function literal(node?: Node | null) {
  if (node?.type !== "string" || node.endIndex - node.startIndex > 258) return;
  const value = node.text;
  return /^(["'])[A-Za-z0-9_./]+\1$/.test(value) ? value.slice(1, -1) : undefined;
}

// Python generated registrations often use a local dictionary assigned
// immediately above the registration. Do not guess across reassignments.
function handlers(node: Node, service: string, arg: Node | undefined | null, result: Reference[]) {
  if (!arg || !serviceName.test(service)) return;
  if (arg.type === "identifier") {
    const statement = node.parent?.type === "assignment" ? node.parent.parent : node.parent;
    if (statement?.type !== "expression_statement") return;
    const assignment = statement.previousNamedSibling?.firstNamedChild;
    if (assignment?.type !== "assignment" || assignment.childForFieldName("left")?.text !== arg.text) return;
    arg = assignment.childForFieldName("right");
  }
  if (arg?.type !== "dictionary") return;
  const entries: Reference[] = [];
  const names = new Set<string>();
  for (const item of arg.namedChildren) {
    if (!item || item.type === "comment") continue;
    if (item.type !== "pair") return;
    const name = literal(item.childForFieldName("key"));
    if (!name || !methodName.test(name) || names.has(name)) return;
    names.add(name);
    const call = item.childForFieldName("value");
    if (call?.type !== "call") continue;
    const fn = call.childForFieldName("function")?.text;
    const shape = pythonCalls.findIndex((kind) => fn === "grpc." + kind + "_rpc_method_handler");
    const route = "/" + service + "/" + name;
    if (shape < 0 || !validPath(route) || !call.childForFieldName("arguments")?.namedChildCount) continue;
    entries.push({
      role: "handler",
      route,
      method: "RPC",
      line: item.startPosition.row + 1,
      operation: shapes[shape],
    });
  }
  result.push(...entries.slice(0, 101 - result.length));
}

function stubs(root: Node, result: Reference[]) {
  const { names, declared } = bindings(root);
  const grpc = names.get("grpc");
  // This generator emits a module-level require and constructs the client
  // from the exported descriptor. A bare path-shaped object isn't evidence.
  if (
    !declared.has("grpc") ||
    grpc?.type !== "call_expression" ||
    !/^require\(\s*(['"])(?:@grpc\/grpc-js|grpc)\1\s*\)$/.test(grpc.text)
  )
    return;
  for (const [client, init] of names) {
    if (
      init.type !== "call_expression" ||
      init.childForFieldName("function")?.text !== "grpc.makeGenericClientConstructor"
    )
      continue;
    const args = init.childForFieldName("arguments")?.namedChildren.filter((n) => n?.type !== "comment");
    const ref = args?.[0];
    if (ref?.type !== "identifier" || args?.some((arg) => arg?.type === "spread_element")) continue;
    const service = names.get(ref.text);
    if (
      !declared.has(ref.text) ||
      !service ||
      service.endIndex >= init.startIndex ||
      grpc.endIndex >= init.startIndex
    )
      continue;
    const entries = members(service);
    if (!entries) continue;
    for (const [name, value] of entries) {
      const descriptor = members(value);
      const path = descriptor?.get("path");
      const route = literal(path);
      if (!path || !route || !validPath(route)) continue;
      const req = descriptor?.get("requestStream")?.type,
        res = descriptor?.get("responseStream")?.type;
      if ((req !== "true" && req !== "false") || (res !== "true" && res !== "false")) continue;
      if (!descriptor?.has("requestSerialize") || !descriptor.has("responseDeserialize")) continue;
      const operation = shapes[Number(req === "true") + 2 * Number(res === "true")];
      result.push({
        role: "client",
        route,
        method: "RPC",
        operation,
        symbol: client + "." + name,
        line: path.startPosition.row + 1,
      });
      if (result.length > 100) return;
    }
  }
}

export async function grpcReferences(pool: ParserPool, file: string, text: string) {
  if (/\.proto$/i.test(file)) return contracts(text);
  const result: Reference[] = [];
  if (
    !/\b(?:makeGenericClientConstructor|make(?:Unary|ClientStream|ServerStream|BidiStream)Request|(?:stream|unary)_(?:stream|unary)|method_handlers_generic_handler|add_registered_method_handlers)\b/.test(
      text,
    )
  )
    return result;
  const parsed = await pool.parseFile(file, text);
  if (!parsed) throw Error("Cannot parse RPC source.");
  try {
    const root = parsed.tree.rootNode;
    if (root.hasError || root.descendantCount > 80000) throw Error("Unsupported RPC source.");
    const py = parsed.language === "python";
    if (!py && text.includes("makeGenericClientConstructor")) stubs(root, result);
    for (const node of root.descendantsOfType(py ? "call" : "call_expression")) {
      if (!node || result.length > 100) break;
      const fn = node.childForFieldName("function");
      if (!fn || fn.endIndex - fn.startIndex > 128) continue;
      const callee = /^([A-Za-z_]\w*)\.(\w+)$/.exec(fn.text);
      if (!callee) continue;
      const args = node.childForFieldName("arguments")?.namedChildren.filter((n) => n?.type !== "comment");
      const route = literal(args?.[0]);
      if (!route) continue;
      if (
        py &&
        (fn.text === "grpc.method_handlers_generic_handler" || callee[2] === "add_registered_method_handlers")
      ) {
        handlers(node, route, args?.[1], result);
        continue;
      }
      const shape = (py ? pythonCalls : jsCalls).indexOf(callee[2]);
      if (shape < 0 || !validPath(route)) continue;
      result.push({
        role: "client",
        method: "RPC",
        route,
        operation: shapes[shape],
        line: node.startPosition.row + 1,
      });
    }
    return result;
  } finally {
    parsed.dispose();
  }
}
