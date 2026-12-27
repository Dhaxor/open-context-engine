import type { Node } from "web-tree-sitter";

// Read generated source as syntax. Preserve the nodes for precise source
// jumps. Do not import modules, invoke getters or follow object references.
export function word(node?: Node | null): string | undefined {
  if (!node || node.endIndex - node.startIndex > 102) return;
  if (node.type !== "string") return;
  return /^(["'])([A-Za-z_]\w{0,99})\1$/.exec(node.text)?.[2];
}
function key(node?: Node | null) {
  if (node?.type === "property_identifier" && /^[A-Za-z_]\w{0,99}$/.test(node.text)) return node.text;
  return word(node);
}

export function members(obj?: Node | null) {
  if (obj?.type !== "object") return;
  const result = new Map<string, Node>();
  for (const item of obj.namedChildren) {
    if (item?.type === "comment") continue;
    if (item?.type !== "pair") return;
    const name = key(item.childForFieldName("key"));
    const value = item.childForFieldName("value");
    // A spread, a computed key or a duplicate can replace an earlier value.
    if (!name || name === "__proto__" || result.has(name) || !value) return;
    result.set(name, value);
  }
  return result;
}

function unwrap(value: Node | null) {
  while (
    value &&
    ["as_expression", "satisfies_expression", "parenthesized_expression"].includes(value.type)
  ) {
    value = value.firstNamedChild;
  }
  return value;
}

// Only module-level declaration initializers and explicit CommonJS exports.
// An ambiguous binding can't safely connect a service with a constructor.
export function bindings(root: Node) {
  const found = new Map<string, Node>();
  const seen = new Set<string>();
  const declared = new Set<string>();
  function record(name: string, value: Node | null) {
    if (!/^[A-Za-z_]\w{0,99}$/.test(name)) return;
    if (seen.has(name)) {
      found.delete(name);
      return;
    }
    seen.add(name);
    const node = unwrap(value);
    if (node) found.set(name, node);
  }
  for (const top of root.namedChildren) {
    const stmt = top?.type === "export_statement" ? top.childForFieldName("declaration") : top;
    if (!stmt) continue;
    if (stmt.type === "lexical_declaration" || stmt.type === "variable_declaration") {
      for (const decl of stmt.namedChildren) {
        if (decl?.type !== "variable_declarator") continue;
        const name = decl.childForFieldName("name");
        if (name?.type !== "identifier") continue;
        declared.add(name.text);
        let value = decl.childForFieldName("value");
        if (
          value?.type === "assignment_expression" &&
          value.childForFieldName("left")?.text === "exports." + name.text
        )
          value = value.childForFieldName("right");
        record(name.text, value);
      }
    } else if (stmt.type === "expression_statement") {
      const expr = stmt.firstNamedChild;
      if (expr?.type !== "assignment_expression") continue;
      const lhs = expr.childForFieldName("left")?.text;
      if (!lhs) continue;
      const value = expr.childForFieldName("right");
      const base = /^(?:exports\.)?([A-Za-z_]\w*)/.exec(lhs)?.[1];
      if (!base) continue;
      if (lhs === "exports." + base) {
        // CommonJS compilers initialize export chains to void 0.
        if (!seen.has(base) && (value?.type === "assignment_expression" || value?.text === "void 0"))
          continue;
        record(base, value);
      } else {
        // A top-level reassignment or member write can invalidate a descriptor.
        found.delete(base);
        seen.add(base);
      }
    }
  }
  return { names: found, declared };
}
