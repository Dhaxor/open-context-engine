import type { Node } from "web-tree-sitter";
import type { Reference } from "./service-map";

// Generated clients using APIResource expose an HTTP transport on this._client.
// Check the actual imports and containing class, not a generator banner. Never
// run a tag, inspect argument values or infer routes from string concatenation.
function imported(root: Node, name: string, source: RegExp) {
  return root.namedChildren.some((node) => {
    if (node?.type !== "import_statement" || node.children.some((x) => x?.type === "type")) return false;
    const specifier = node.childForFieldName("source")?.text;
    if (!specifier || !source.test(specifier.slice(1, -1))) return false;
    return node.descendantsOfType("import_specifier").some((spec) => spec?.text === name);
  });
}

function taggedPath(arg: Node) {
  if (arg.type !== "call_expression" || arg.childForFieldName("function")?.text !== "path") return;
  const template = arg.childForFieldName("arguments");
  if (template?.type !== "template_string" || template.text.length > 512) return;
  let route = "";
  for (const part of template.namedChildren) {
    if (part?.type === "string_fragment") route += part.text;
    else if (
      part?.type === "template_substitution" &&
      part.namedChildCount === 1 &&
      part.firstNamedChild?.type === "identifier"
    ) {
      const name = part.firstNamedChild.text;
      if (!/^[A-Za-z_]\w*$/.test(name) || !route.endsWith("/") || /[?#]/.test(route)) return;
      route += "{" + name + "}";
    } else return;
  }
  return route;
}

export function resourceReader(root: Node) {
  if (!imported(root, "APIResource", /^(?:\.\.\/)+core\/resource(?:\.js)?$/)) return;
  const hasTag = imported(root, "path", /^(?:\.\.\/)+internal\/utils\/path(?:\.js)?$/);
  return (
    call: Node,
    callee: string,
    arg: Node | undefined | null,
    literal: string | undefined,
  ): Pick<Reference, "method" | "route" | "operation"> | undefined => {
    const match = /^this\._client\.(getAPIList|get|post|put|patch|delete|options|head)$/.exec(
      callee.replace(/\s+/g, ""),
    );
    if (!match || !arg) return;
    let owner: Node | null = call.parent;
    while (owner && owner.type !== "method_definition") {
      if (
        [
          "function_expression",
          "function_declaration",
          "generator_function",
          "generator_function_declaration",
          "class",
          "class_declaration",
          "object",
        ].includes(owner.type)
      )
        return;
      owner = owner.parent;
    }
    const cls = owner?.parent?.parent;
    if (
      !owner ||
      cls?.type !== "class_declaration" ||
      owner.children.some((child) => child?.type === "static")
    )
      return;
    const heritage = cls.namedChildren.find((child) => child?.type === "class_heritage");
    const base = heritage?.descendantsOfType("extends_clause")[0]?.childForFieldName("value");
    if (
      (base ?? (heritage?.firstChild?.type === "extends" ? heritage.lastNamedChild : undefined))?.text !==
      "APIResource"
    )
      return;
    if (cls.parent?.type !== "program" && cls.parent?.type !== "export_statement") return;
    const methodName = owner.childForFieldName("name")?.text;
    const resource = cls.childForFieldName("name")?.text;
    if (
      !methodName ||
      !resource ||
      !/^[A-Za-z_]\w{0,99}$/.test(methodName) ||
      !/^[A-Za-z_]\w{0,99}$/.test(resource)
    )
      return;
    if (!literal && hasTag) {
      // Reject shadowed tags. Conservatively skip ambiguous bindings anywhere
      // in the method, including nested destructuring and arrow parameters.
      const binds = owner.descendantsOfType([
        "formal_parameters",
        "variable_declarator",
        "function_declaration",
        "catch_clause",
        "arrow_function",
        "for_in_statement",
      ]);
      for (const binding of binds) {
        const name =
          binding?.type === "formal_parameters"
            ? binding
            : (binding?.childForFieldName("name") ??
              binding?.childForFieldName("parameter") ??
              binding?.childForFieldName("left"));
        if (name && /\bpath\b/.test(name.text)) return;
      }
    }
    const route = literal ?? (hasTag ? taggedPath(arg) : undefined);
    if (!route) return;
    return {
      route,
      method: match[1] === "getAPIList" ? "GET" : match[1].toUpperCase(),
      operation: resource + "." + methodName,
    };
  };
}
