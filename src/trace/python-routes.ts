import type { Node } from "web-tree-sitter";
import type { Reference } from "./service-map";

type Router = { flask: boolean; prefix: string };
const constructors = new Set(["flask.Flask", "flask.Blueprint", "fastapi.FastAPI", "fastapi.APIRouter"]);
const simple = new Set(["app", "router", "server", "fastify"]);

function argumentsOf(call: Node) {
  const positional: Node[] = [];
  const keywords = new Map<string, Node>();
  const args = call.childForFieldName("arguments");
  if (!args || call.hasError) return;
  for (const arg of args.namedChildren) {
    if (!arg || arg.type === "comment") continue;
    if (arg.type === "dictionary_splat" || arg.type === "list_splat") return;
    if (arg.type === "keyword_argument") {
      const key = arg.childForFieldName("name")?.text;
      const value = arg.childForFieldName("value");
      if (!key || !value || keywords.has(key)) return;
      keywords.set(key, value);
    } else positional.push(arg);
  }
  return { positional, keywords };
}

// Only propagate a constructor prefix to decorators in the same module.
// A registration in a different module can add another mount point.
export function pythonHandlers(
  root: Node,
  literal: (node?: Node | null) => string | undefined,
  localRoute: (path: string) => string | undefined,
  verbs: ReadonlySet<string>,
) {
  const imports = new Map<string, string>();
  const routers = new Map<string, Router | null>();
  const result: Reference[] = [];
  for (const statement of root.namedChildren) {
    if (!statement) continue;
    if (statement.type === "import_statement" || statement.type === "import_from_statement") {
      const module = statement.childForFieldName("module_name")?.text;
      for (const item of statement.childrenForFieldName("name")) {
        if (!item) continue;
        const name = item.childForFieldName("name")?.text ?? item.text;
        const alias = item.childForFieldName("alias")?.text ?? name;
        imports.set(alias, module ? module + "." + name : name);
        routers.set(alias, null);
      }
      continue;
    }
    const assignment = statement.firstNamedChild;
    if (statement.type === "expression_statement" && assignment?.type === "assignment") {
      const left = assignment.childForFieldName("left"),
        call = assignment.childForFieldName("right");
      if (left?.type !== "identifier") continue;
      const owner = left.text;
      routers.set(owner, null);
      const name = call?.type === "call" ? call.childForFieldName("function")?.text : undefined;
      const [base, ...rest] = name?.split(".") ?? [];
      const symbol = [imports.get(base), ...rest].join(".");
      imports.delete(owner);
      if (!call || !constructors.has(symbol)) continue;
      const args = argumentsOf(call);
      if (!args) continue;
      const flask = symbol.startsWith("flask.");
      const group = symbol === "flask.Blueprint" || symbol === "fastapi.APIRouter";
      const key = flask ? "url_prefix" : "prefix";
      // A Blueprint may pass url_prefix positionally. Don't guess its value.
      if (symbol === "flask.Blueprint" && args.positional.length > 2) continue;
      const prefix = group && args.keywords.has(key) ? literal(args.keywords.get(key)) : "";
      if (
        prefix === undefined ||
        (prefix && (!prefix.startsWith("/") || prefix.includes("//") || (!flask && prefix.endsWith("/"))))
      )
        continue;
      routers.set(owner, { flask, prefix: flask ? prefix.replace(/\/$/, "") : prefix });
      continue;
    }
    if (statement.type !== "decorated_definition") continue;
    const definition = statement.childForFieldName("definition");
    if (definition?.type !== "function_definition") continue;
    const operation = definition.childForFieldName("name")?.text;
    for (const decorator of statement.namedChildren) {
      const call = decorator?.firstNamedChild;
      if (decorator?.type !== "decorator" || call?.type !== "call") continue;
      const callee = call.childForFieldName("function")?.text;
      const match =
        callee && /^(\w+)\.(get|post|put|delete|patch|head|options|route|api_route)$/.exec(callee);
      if (!match) continue;
      const [, owner, verb] = match;
      const router = routers.get(owner);
      // Keep standalone @app.get("/path") snippets, but never drop a
      // prefix from a declared router that we could not resolve.
      if (!router && (routers.has(owner) || !simple.has(owner))) continue;
      const multi = verb === "route" || verb === "api_route";
      if (multi && (!router || router.flask !== (verb === "route"))) continue;
      const args = argumentsOf(call);
      if (!args || args.positional.length > 1) continue;
      const key = router?.flask ? "rule" : "path";
      if (args.positional.length && args.keywords.has(key)) continue;
      const raw = literal(args.positional[0] ?? args.keywords.get(key));
      if (raw === undefined || raw.startsWith("//")) continue;
      if (!raw.startsWith("/") && !(raw === "" && router?.prefix && !router.flask)) continue;
      const path = (router?.prefix ?? "") + raw;
      // A path converter can span multiple segments. Keep it unresolved.
      if (!router?.flask && path.includes(":")) continue;
      if (router?.flask && /[{}:]/.test(path.replace(/<(?:int|float|uuid|string):\w+>/g, ""))) continue;
      const route = localRoute(
        router?.flask ? path.replace(/<(?:(?:int|float|uuid|string):)?(\w+)>/g, "{$1}") : path,
      );
      if (!route) continue;
      const list = args.keywords.get("methods");
      let methods = [multi ? "GET" : verb.toUpperCase()];
      if (list) {
        if (!multi || !["list", "tuple", "set"].includes(list.type) || list.namedChildCount > 32) continue;
        methods = list.namedChildren
          .filter((n) => n?.type !== "comment")
          .map((n) => literal(n)?.toUpperCase() ?? "");
        if (methods.some((m) => !verbs.has(m))) continue;
      }
      for (const method of new Set(methods)) {
        const site: Reference = { role: "handler", method, route, line: decorator.startPosition.row + 1 };
        if (router && operation && /^\w{1,100}$/.test(operation)) site.operation = operation;
        result.push(site);
        if (result.length > 100) return result;
      }
    }
  }
  return result;
}
