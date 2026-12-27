import type { Node as TsNode } from "web-tree-sitter";
import { Ctx, LanguageGraphSpec, fieldText, findChild, pushCall, pushExport, pushHeritage, pushImport, resolveRelative, stringNodeText } from "./shared";

// ─── TypeScript / JavaScript ─────────────────────────────────────────────────

export function tsSpec(): LanguageGraphSpec {
  return {
    visit(node, ctx) {
      switch (node.type) {
        case "import_statement": return visitTsImport(node, ctx);
        case "export_statement": return visitTsExport(node, ctx);
        case "class_declaration":
        case "abstract_class_declaration":
          return visitTsClass(node, ctx);
        case "interface_declaration":
          return visitTsInterface(node, ctx);
        case "call_expression":
          // dynamic import / require live here.
          visitTsDynamicImportLike(node, ctx);
          if (ctx.anyImports) visitTsCall(node, ctx);
          return;
        case "assignment_expression":
          if (fieldText(node, "left") === "module.exports") pushDefaultExport(ctx, node.childForFieldName("right"));
          return;
      }
    },
  };
}

function visitTsImport(node: TsNode, ctx: Ctx): void {
  const required = findChild(node, "import_require_clause"); // import x = require("./m")
  const source = (required ?? node).childForFieldName("source");
  const specifierRaw = source ? stringNodeText(source) : null;
  if (!specifierRaw) return;
  const targetPath = resolveRelative(ctx.filePath, specifierRaw);
  if (!targetPath) return; // bare imports (e.g. "react") are dropped by current semantics
  if (required) {
    const name = findChild(required, "identifier")?.text;
    if (name) pushImport(ctx, targetPath, { sourceSymbol: name });
    return;
  }

  // Detect top-level "type" / "typeof" tokens BEFORE the import_clause —
  // these mark the WHOLE statement as type-only.
  let stmtTypeOnly = false;
  for (const child of node.children) {
    if (!child) continue;
    if (child.type === "import_clause") break;
    if (child.text === "type" || child.text === "typeof") { stmtTypeOnly = true; break; }
  }

  // Side-effect import: `import './x'` — no import_clause.
  const clause = findChild(node, "import_clause");
  if (!clause) {
    pushImport(ctx, targetPath, { confidence: 0.9 });
    return;
  }

  for (const child of clause.namedChildren) {
    if (!child) continue;
    if (child.type === "identifier") {
      // default import
      pushImport(ctx, targetPath, { sourceSymbol: child.text, targetSymbol: "default", isTypeOnly: stmtTypeOnly });
    } else if (child.type === "named_imports") {
      for (const spec of child.namedChildren) {
        if (!spec || spec.type !== "import_specifier") continue;
        const perSpecTypeOnly = stmtTypeOnly || spec.children.some((c) => c && (c.text === "type" || c.text === "typeof"));
        const name = fieldText(spec, "name");
        const alias = fieldText(spec, "alias") ?? name;
        if (!alias) continue;
        pushImport(ctx, targetPath, { sourceSymbol: alias, targetSymbol: name, isTypeOnly: perSpecTypeOnly });
      }
    } else if (child.type === "namespace_import") {
      // * as ns
      const id = child.namedChildren.find((c) => c && c.type === "identifier");
      if (id) pushImport(ctx, targetPath, { sourceSymbol: id.text, isTypeOnly: stmtTypeOnly, namespace: true });
    }
  }
}

function visitTsExport(node: TsNode, ctx: Ctx): void {
  // Re-export — `export { a } from './m'` / `export * from './m'` / `export * as ns from './m'`
  const source = node.childForFieldName("source");
  if (source) {
    const specifierRaw = stringNodeText(source);
    if (!specifierRaw) return;
    const targetPath = resolveRelative(ctx.filePath, specifierRaw);
    if (!targetPath) return;

    // The export clause itself
    const exportClause = findChild(node, "export_clause");
    const namespaceExport = findChild(node, "namespace_export");
    const starToken = node.children.find((c) => c && c.text === "*" && c.type === "*");

    if (exportClause) {
      // `export { a, b as c } from './m'` — emit BOTH imports (for graph
      // walking) AND exports (for "what does this file expose")
      for (const spec of exportClause.namedChildren) {
        if (!spec || spec.type !== "export_specifier") continue;
        const name = fieldText(spec, "name");
        const alias = fieldText(spec, "alias") ?? name;
        if (name) pushImport(ctx, targetPath, { sourceSymbol: alias, targetSymbol: name, confidence: 0.95 });
        if (alias) pushExport(ctx, alias);
      }
    } else if (namespaceExport) {
      // `export * as ns from './m'`
      const id = namespaceExport.namedChildren.find((c) => c && c.type === "identifier");
      if (id) {
        pushImport(ctx, targetPath, { sourceSymbol: id.text, confidence: 0.9 });
        pushExport(ctx, id.text);
      }
    } else if (starToken) {
      // `export * from './m'`
      pushImport(ctx, targetPath, { confidence: 0.9 });
    }
    return;
  }

  if (node.children.some((c) => c && c.type === "default")) {
    pushDefaultExport(ctx, node.childForFieldName("declaration") ?? node.childForFieldName("value"));
  }

  // Local exports — `export const X = ...`, `export function f(){}`, etc.
  for (const child of node.namedChildren) {
    if (!child) continue;
    if (child.type === "export_clause") {
      for (const spec of child.namedChildren) {
        if (!spec || spec.type !== "export_specifier") continue;
        const name = fieldText(spec, "name");
        if (name) pushExport(ctx, fieldText(spec, "alias") ?? name, name);
      }
      continue;
    }
    if (child.type === "lexical_declaration" || child.type === "variable_declaration") {
      for (const decl of child.namedChildren) {
        if (decl && decl.type === "variable_declarator") {
          const name = fieldText(decl, "name");
          if (name) pushExport(ctx, name);
        }
      }
      continue;
    }
    const name = fieldText(child, "name");
    if (name) pushExport(ctx, name);
  }
}

/** Which of a file's names `import x from "./file"` gets. */
function pushDefaultExport(ctx: Ctx, what: TsNode | null): void {
  const name = what?.type === "identifier" ? what.text : what && fieldText(what, "name");
  if (name) ctx.edges.push({ sourcePath: ctx.filePath, sourceSymbol: "default", targetPath: ctx.filePath, targetSymbol: name, kind: "exports", confidence: 1.0 });
}

function visitTsClass(node: TsNode, ctx: Ctx): void {
  const className = fieldText(node, "name");
  if (className) pushExport(ctx, className);
  const heritage = findChild(node, "class_heritage");
  if (!heritage || !className) return;
  for (const child of heritage.namedChildren) {
    if (!child) continue;
    if (child.type === "extends_clause") {
      for (const t of typeIdentifiersIn(child)) pushHeritage(ctx, "extends", className, t);
    } else if (child.type === "implements_clause") {
      for (const t of typeIdentifiersIn(child)) pushHeritage(ctx, "implements", className, t);
    }
  }
}

function visitTsInterface(node: TsNode, ctx: Ctx): void {
  const name = fieldText(node, "name");
  if (name) pushExport(ctx, name);
  if (!name) return;
  for (const child of node.namedChildren) {
    if (child && child.type === "extends_type_clause") {
      for (const t of typeIdentifiersIn(child)) pushHeritage(ctx, "extends", name, t);
    }
  }
}

function visitTsDynamicImportLike(node: TsNode, ctx: Ctx): void {
  const fn = node.childForFieldName("function");
  if (!fn) return;
  const isImport = fn.type === "import";
  const isRequire = fn.type === "identifier" && fn.text === "require";
  if (!isImport && !isRequire) return;
  const args = node.childForFieldName("arguments");
  const first = args?.namedChildren.find((c) => c && c.type === "string");
  if (!first) return;
  const specifierRaw = stringNodeText(first);
  if (!specifierRaw) return;
  const targetPath = resolveRelative(ctx.filePath, specifierRaw);
  if (!targetPath) return;
  // const b = require("./b"), const { a, c: d } = await import("./b")
  const holder = node.parent?.type === "await_expression" ? node.parent.parent : node.parent;
  const names = holder?.type === "variable_declarator" ? holder.childForFieldName("name") : null;
  if (names?.type === "identifier") return pushImport(ctx, targetPath, { sourceSymbol: names.text, confidence: 0.9 });
  // const c = require("./b").c
  const taken = holder?.type === "member_expression" && holder.parent?.type === "variable_declarator" ? holder.parent.childForFieldName("name") : null;
  if (taken?.type === "identifier") return pushImport(ctx, targetPath, { sourceSymbol: taken.text, targetSymbol: fieldText(holder!, "property"), confidence: 0.9 });
  pushImport(ctx, targetPath, { confidence: 0.7 });
  if (names?.type !== "object_pattern") return;
  for (const part of names.namedChildren) {
    const name = part?.type === "shorthand_property_identifier_pattern" ? part.text : part?.type === "pair_pattern" ? fieldText(part, "key") : undefined;
    if (part && name) pushImport(ctx, targetPath, { sourceSymbol: fieldText(part, "value") ?? name, targetSymbol: name, confidence: 0.9 });
  }
}

// The pinned grammar parses await fn<T>() as a call whose function is
// "await fn". The source position belongs to fn. Keep (await fn)<T>()
// opaque: the call there is to the resolved value, not to fn itself.
export function tsCallee(node: TsNode): TsNode | null {
  let fn = node.childForFieldName("function");
  if (fn?.type === "await_expression" && node.childForFieldName("type_arguments")) {
    while (fn?.type === "await_expression") fn = fn.lastNamedChild;
  }
  return fn;
}

function visitTsCall(node: TsNode, ctx: Ctx): void {
  const fn = tsCallee(node);
  if (!fn) return;
  let calleeName: string | undefined;
  if (fn.type === "identifier") calleeName = fn.text;
  else if (fn.type === "member_expression") {
    const obj = fn.childForFieldName("object");
    if (obj && obj.type === "identifier") calleeName = obj.text;
  }
  if (!calleeName) return;
  const target = ctx.importAliases.get(calleeName);
  if (!target) return;
  // A namespace member names an export. Members of named/default imports
  // belong to the imported object. Keep the shared alias intact across calls.
  const member = target.namespace && fn.type === "member_expression" && fieldText(fn, "property");
  pushCall(ctx, member ? { ...target, targetSymbol: member } : target);
}

function typeIdentifiersIn(node: TsNode): string[] {
  const out: string[] = [];
  const stack: TsNode[] = [node];
  while (stack.length) {
    const n = stack.pop()!;
    if (!n) continue;
    if (n.type === "type_identifier" || n.type === "identifier") {
      out.push(n.text);
      continue; // don't descend into a leaf identifier
    }
    if (n.type === "generic_type" || n.type === "type_arguments") {
      // skip into the base name only; type args are descendants of the same node.
    }
    for (const c of n.namedChildren) if (c) stack.push(c);
  }
  return out;
}
