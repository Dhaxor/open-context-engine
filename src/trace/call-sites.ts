import {
  classMethods,
  qualified,
  instanceReceivers,
  fieldReceiver,
  queueRefills,
  receiverTypes,
  type Method,
  type Dispatch,
} from "./class-methods";
import type { Node } from "web-tree-sitter";
import type { ParserPool } from "../core/ast-graph-shared";
import { tsCallee, tsSpec } from "../core/ast-graph/typescript";
import { pySpec } from "../core/ast-graph/python";
import { type Ctx, fieldText, resolveRelative, stringNodeText } from "../core/ast-graph/shared";

type Address = { file: string; name: string };
export type FieldLink = { address: Destination; local: boolean; site: ForwardSite };
type Spread = { source: string; site: ForwardSite };
export type Destination = Address & {
  member?: string;
  dispatch?: Dispatch;
  factory?: string;
  field?: string;
  refill?: { file: string; owner: string; field: string };
  spreads?: Spread[];
};
export type ForwardSite = Address & {
  line: number;
  column: number;
  spread?: true;
  extends?: true;
  parameter?: true;
  declared?: true;
};
export type CallSite = ForwardSite & { spelling: string; via?: ForwardSite[] };
type Call = CallSite & { destination: Destination; local: boolean };
type Forward = { file: string; line: number; column: number; name?: string; namespace?: boolean } | null;
export type Definition = Address & {
  line: number;
  column?: number;
  method?: Method;
  methods?: (Method & { line: number })[];
};
export type SourceCalls = {
  definitions: Map<string, Definition>;
  classes: Map<string, Definition>;
  factories: Map<string, ForwardSite>;
  instances: Map<string, ForwardSite & { binding: number }>;
  fields: Map<string, FieldLink | null>;
  typeFields: Map<string, ForwardSite>;
  bases: Map<string, FieldLink & { blocked: Set<string>; argument?: FieldLink }>;
  exposed: Map<string, string>;
  forwards: Map<string, Forward>;
  stars: Forward[];
  opaqueExports: boolean;
  calls: Call[];
  ambiguous: boolean;
};

const boundaries = new Set([
  "function_definition",
  "function_declaration",
  "arrow_function",
  "function_expression",
  "method_definition",
  "function",
  "generator_function",
  "generator_function_declaration",
  "class",
  "class_definition",
  "class_declaration",
  "abstract_class_declaration",
  "lambda",
  "list_comprehension",
  "generator_expression",
  "set_comprehension",
  "dictionary_comprehension",
]);
const children = (n: Node) => n.namedChildren.filter((c): c is Node => !!c);
function names(n: Node | null, set: Set<string>) {
  if (!n) return;
  if (n.type === "identifier" || n.type === "type_identifier") set.add(n.text);
  for (const id of n.descendantsOfType(["identifier", "shorthand_property_identifier_pattern"]))
    if (id) set.add(id.text);
}

// Type qualifiers and default expressions can reference the same imported
// value as the body without introducing a parameter by that name.
function parameterBindings(params: Node | null, bound: Set<string>) {
  const stack = params ? [params] : [];
  while (stack.length) {
    const n = stack.pop()!;
    switch (n.type) {
      case "required_parameter":
      case "optional_parameter":
        names(n.childForFieldName("pattern") ?? n.childForFieldName("name") ?? n, bound);
        break;
      case "assignment_pattern":
        names(n.childForFieldName("left"), bound);
        break;
      case "formal_parameters":
        stack.push(...children(n));
        break;
      default:
        names(n, bound);
    }
  }
}

// A common local API is a const object made from imported namespaces.
// Keep only objects whose uses are all direct method calls. Passing the
// object elsewhere, assigning through it or computing a key loses proof.
function namespaceObjects(
  root: Node,
  ctx: Ctx,
  hidden: Set<string>,
  resolve: (path: string, file: string) => string | undefined,
) {
  const objects = new Map<string, { binding: number; spreads: Spread[]; explicit: Set<string> }>();
  const namespaces = new Set<string>();
  for (const node of root.descendantsOfType("namespace_import")) {
    const id = node?.namedChildren.find((child) => child?.type === "identifier");
    if (id) namespaces.add(id.text);
  }
  if (!namespaces.size) return objects;
  for (const line of children(root)) {
    if (line.type !== "lexical_declaration" || line.firstChild?.type !== "const") continue;
    for (const decl of children(line)) {
      const ref = decl.childForFieldName("name"),
        obj = decl.childForFieldName("value");
      if (ref?.type !== "identifier" || obj?.type !== "object" || obj.namedChildCount > 512) continue;
      const spreads: Spread[] = [];
      const explicit = new Set<string>();
      const ok = children(obj).every((item) => {
        if (item.type === "comment") return true;
        if (item.type === "pair") {
          const key = item.childForFieldName("key");
          if (key?.type !== "property_identifier" || key.text === "__proto__") return false;
          explicit.add(key.text);
          return true;
        }
        if (item.type !== "spread_element" || spreads.length >= 16) return false;
        const id = item.firstNamedChild;
        if (id?.type !== "identifier" || !namespaces.has(id.text) || hidden.has(id.text)) return false;
        const alias = ctx.importAliases.get(id.text);
        if (!alias || alias.targetSymbol) return false;
        const source = resolve(alias.targetPath, ctx.filePath);
        if (!source) return false;
        const { row, column } = id.startPosition;
        spreads.push({
          source,
          site: { file: ctx.filePath, name: id.text, line: row + 1, column: column + 1, spread: true },
        });
        return true;
      });
      if (ok && spreads.length)
        objects.set(ref.text, { binding: ref.startIndex, spreads: spreads.reverse(), explicit });
    }
  }
  return methodOnlyUses(root, objects);
}

function methodOnlyUses<T extends { binding: number }>(root: Node, objects: Map<string, T>) {
  if (!objects.size) return objects;
  for (const ref of root.descendantsOfType([
    "identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
  ])) {
    if (!ref) continue;
    const obj = objects.get(ref.text);
    if (!obj || obj.binding === ref.startIndex) continue;
    let member = ref;
    while (
      member.parent?.type === "member_expression" &&
      member.parent.childForFieldName("object")?.id === member.id
    )
      member = member.parent;
    if (
      member === ref ||
      member.parent?.type !== "call_expression" ||
      member.parent.childForFieldName("function")?.id !== member.id
    )
      objects.delete(ref.text);
  }
  return objects;
}

// A conservative scope check. Treat a possible local binding anywhere in the
// body as shadowing throughout it. Never attribute a callback to its parent.
function inspect(
  body: Node,
  shadow: Set<string>,
  calls: Node[],
  budget: { left: number },
  refill?: (assignment: Node) => boolean,
  writes = new Set<string>(),
  parameters?: ReadonlyMap<string, Node>,
) {
  const stack = [body];
  while (stack.length) {
    if (--budget.left < 0) throw Error("Call scan limit");
    const n = stack.pop()!;
    const field = (key: string) => names(n.childForFieldName(key), shadow);
    if (boundaries.has(n.type)) {
      field("name");
      continue;
    }
    // A write to an instance field or its methods invalidates that path.
    let target = ["assignment_expression", "augmented_assignment_expression", "for_in_statement"].includes(
      n.type,
    )
      ? n.childForFieldName("left")
      : n.type === "update_expression" || (n.type === "unary_expression" && n.firstChild?.type === "delete")
        ? n.childForFieldName("argument")
        : null;
    let propertyWrite = false;
    while (
      target?.type === "member_expression" ||
      target?.type === "subscript_expression" ||
      target?.type === "non_null_expression"
    ) {
      const obj: Node | null =
        target.type === "non_null_expression" ? target.firstNamedChild : target.childForFieldName("object");
      if (obj?.type === "this" || (obj?.type === "identifier" && parameters?.has(obj.text))) {
        writes.add(obj.text + "." + (fieldText(target, "property") ?? "*"));
        propertyWrite = obj.type === "identifier";
      }
      target = obj;
    }
    // Writing a property of a returned object does not rebind any of the
    // names used to obtain it (e.g. ctx.seen.get(key)!.visited = true).
    if (target?.type === "call_expression") propertyWrite = true;
    if (target && !propertyWrite && n.type === "unary_expression") names(target, shadow);
    switch (n.type) {
      case "variable_declarator":
        field("name");
        break;
      case "assignment_expression":
        if (!propertyWrite && !refill?.(n)) field("left");
        break;
      case "assignment":
      case "augmented_assignment":
      case "augmented_assignment_expression":
      case "for_statement":
      case "for_in_statement":
        if (!propertyWrite) field("left");
        break;
      case "named_expression":
        field("name");
        break;
      case "update_expression":
      case "delete_statement":
      case "import_statement":
      case "import_from_statement":
      case "as_pattern":
      case "case_pattern":
        names(n, shadow);
        break;
      case "catch_clause":
        field("parameter");
        break;
      case "with_statement":
        if (!n.childForFieldName("body") || n.childForFieldName("object")) continue;
        break;
      case "call":
      case "call_expression":
        calls.push(n);
        break;
    }
    for (const child of children(n)) stack.push(child);
  }
}

// A large generic module can have over 100k syntax nodes. Keep a separate
// ceiling on actual executable nodes inspected, calls, files and source bytes.
const maxSyntaxNodes = 150_000;

// The pinned TS grammar can reject valid type syntax. Retry with
// width-preserving edits in memory, accepting only verified
// type positions in a clean tree. Never change the file or source offsets.
async function parseCalls(pool: ParserPool, file: string, text: string) {
  const original = await pool.parseFile(file, text);
  if (!original || !original.tree.rootNode.hasError || !/\.(?:[cm]?ts|tsx)$/.test(file)) return original;
  const positions: number[][] = [];
  const variance: number[][] = [];
  const separators: number[] = [];
  const ticks: number[] = [];
  let source: string;
  try {
    if (original.tree.rootNode.descendantCount > maxSyntaxNodes) return null;
    source = text
      // The grammar treats escaped backticks in template literal types as
      // delimiters. Only accept replacements in the type's literal text.
      .replace(/\\`/g, (pair, start) => {
        const token = original.tree.rootNode.descendantForIndex(start, start + 2);
        if (text[start - 1] === "\\" || token?.type === "comment") return pair;
        if (ticks.length >= 128) throw Error("Too many escaped backticks");
        ticks.push(start);
        return pair;
      })
      .replace(
        /\bimport\([ \t]*(?:"[\w@./-]+"|'[\w@./-]+')[ \t]*\)(?=\.[a-zA-Z_$])/g,
        (part, start: number) => {
          if (positions.length >= 128) throw Error("Too many import types");
          positions.push([start, start + part.length]);
          return "$".repeat(part.length);
        },
      )
      .replace(
        /([<,]|\*\/|^)([ \t]*)((?:in[ \t]+)?out|in)([ \t]+)([A-Za-z_$][\w$]*)/gm,
        (all, prefix, indent, modifier, gap, name, offset) => {
          if (variance.length >= 128) throw Error("Too many variance modifiers");
          const begin = offset + prefix.length + indent.length;
          // A broken import type elsewhere may have triggered recovery. Don't
          // rewrite ordinary prose containing ", in other..." as a modifier.
          let token = original.tree.rootNode.descendantForIndex(begin, begin + modifier.length);
          for (let depth = 0; token && token.type !== "type_parameters" && depth < 4; depth++) {
            if (token.type === "comment" || token.type === "string_fragment") return all;
            token = token.parent;
          }
          // A badly recovered tree may have lost the type_parameters node.
          // Require the exact parameter and its owner in the repaired tree.
          if (token?.type !== "type_parameters" && prefix !== "<" && prefix !== ",") return all;
          if (name === "as" || name === "satisfies") return all;
          const start = begin + modifier.length + gap.length;
          variance.push([begin, start, start + name.length]);
          return prefix + indent + " ".repeat(modifier.length) + gap + name;
        },
      )
      // Adjacent generic overloads in a type literal can be parsed as a
      // continuation of the previous return type. Use one indentation
      // character for an explicit separator. Reject any edit outside a
      // confirmed pair of signatures below, including JSX and value calls.
      .replace(/^[ \t]+(?=<[A-Za-z_$\s])/gm, (indent, offset) => {
        let i = offset - 1;
        const tree = original.tree.rootNode;
        const at = offset + indent.length;
        const tag = tree.descendantForIndex(at, at + 1);
        if (
          tag?.parent?.type.startsWith("jsx_") ||
          tag?.type === "comment" ||
          tag?.type === "string_fragment"
        )
          return indent;
        while (i >= 0) {
          while (i >= 0 && /\s/.test(text[i])) i--;
          if (i < 0) return indent;
          const prev = tree.descendantForIndex(i, i + 1);
          if (prev?.type !== "comment") break;
          i = prev.startIndex - 1;
        }
        if (!/[\w>\]})"']/.test(text[i]) || (text[i] === ">" && text[i - 1] === "=")) return indent;
        if (separators.length >= 640) throw Error("Too many overloads");
        separators.push(offset + indent.length - 1);
        return indent.slice(0, -1) + ";";
      });
  } finally {
    original.dispose();
  }
  if (!positions.length && !variance.length && !separators.length && !ticks.length) return null;
  let parsed = source === text ? null : await pool.parseFile(file, source);
  // An erroneous parse can mistake a type for a runtime template. Try
  // ordinary type recovery first, so we can keep valid runtime escapes.
  if (ticks.length && (!parsed || parsed.tree.rootNode.hasError)) {
    parsed?.dispose();
    const parts: string[] = [];
    let cursor = 0;
    for (const at of ticks) {
      parts.push(source.slice(cursor, at), "xx");
      cursor = at + 2;
    }
    parts.push(source.slice(cursor));
    parsed = await pool.parseFile(file, parts.join(""));
  } else ticks.length = 0;
  if (!parsed) return null;
  const root = parsed.tree.rootNode;
  if (
    root.hasError ||
    root.descendantCount > maxSyntaxNodes ||
    !ticks.every((at) => root.descendantForIndex(at, at + 2)?.type === "template_literal_type") ||
    !separators.every((at) => {
      const semi = root.descendantForIndex(at, at + 1);
      if (
        semi?.type !== ";" ||
        (semi.parent?.type !== "object_type" && semi.parent?.type !== "interface_body")
      )
        return false;
      const after = semi.nextNamedSibling;
      let before = semi.previousNamedSibling;
      while (before?.type === "comment") before = before.previousNamedSibling;
      return (
        (before?.type === "call_signature" || before?.type === "method_signature") &&
        after?.type === "call_signature" &&
        after.startIndex === at + 1 &&
        before.endPosition.row < after.startPosition.row
      );
    }) ||
    !variance.every(([begin, start, end]) => {
      const name = root.descendantForIndex(start, end);
      const param = name?.parent;
      if (
        name?.type !== "type_identifier" ||
        name.startIndex !== start ||
        name.endIndex !== end ||
        param?.type !== "type_parameter" ||
        param.startIndex !== start ||
        param.parent?.type !== "type_parameters" ||
        ![
          "interface_declaration",
          "type_alias_declaration",
          "class_declaration",
          "abstract_class_declaration",
        ].includes(param.parent.parent?.type ?? "")
      )
        return false;
      // The modifier cannot be part of a comment, a string, or an existing
      // type expression. It sits in trivia before this exact parameter.
      const prev = param.previousSibling;
      return !!prev && prev.endIndex <= begin && !text.slice(prev.endIndex, begin).trim();
    }) ||
    !positions.every(([start, end]) => {
      const node = root.descendantForIndex(start, end);
      if (!node || node.type !== "identifier" || node.startIndex !== start || node.endIndex !== end)
        return false;
      const parent = node.parent;
      return (
        parent?.type === "nested_type_identifier" ||
        (parent?.type === "member_expression" && parent.parent?.type === "type_query")
      );
    })
  ) {
    parsed.dispose();
    return null;
  }
  return parsed;
}

export async function callSites(
  pool: ParserPool,
  file: string,
  text: string,
  resolve: (target: string, from: string) => string | undefined,
): Promise<SourceCalls> {
  const parsed = await parseCalls(pool, file, text);
  if (!parsed) throw Error("No parser");
  try {
    const root = parsed.tree.rootNode;
    if (root.hasError || root.descendantCount > maxSyntaxNodes) throw Error("Unsupported syntax");
    const py = parsed.language === "python";
    const spec = py ? pySpec() : tsSpec();
    const definitions = new Map<string, Definition>();
    const classes = new Map<string, Definition>();
    const factories = new Map<string, ForwardSite>();
    const instances: SourceCalls["instances"] = new Map();
    const heritage = new Map<string, { node: Node; blocked: Set<string>; argument?: Node }>();
    const bases: SourceCalls["bases"] = new Map();
    const interfaces = new Set<string>();
    const typeImports = new Map<string, { targetPath: string; targetSymbol: string }>();
    const exposed = new Map<string, string>();
    const calls: Call[] = [];
    const forwards = new Map<string, Forward>();
    const stars: Forward[] = [];
    // Absence must be proven before looking through a sibling wildcard or
    // an earlier spread. Never infer absence from opaque export shapes.
    let opaqueExports = !py && /\b(?:module\s*\.\s*exports|exports\s*[\[.])/.test(text);
    const rebindings = new Map<string, { line: number; column: number }>();
    const forward = (alias: string, link: Forward) => forwards.set(alias, forwards.has(alias) ? null : link);
    const at = (node: Node) => ({ line: node.startPosition.row + 1, column: node.startPosition.column + 1 });
    const hidden = new Set<string>();
    const ctx: Ctx = { filePath: file, edges: [], exports: [], importAliases: new Map(), anyImports: false };
    const bodies = new Map<string, Node>();
    const budget = { left: 60000 };
    function define(name: string | undefined, node: Node) {
      if (!name || name.length > 200 || !node.childForFieldName("body")) return;
      if (bodies.has(name) || classes.has(name)) hidden.add(name);
      bodies.set(name, node);
      definitions.set(name, { file, name, line: node.startPosition.row + 1 });
      if (py) exposed.set(name, name);
    }
    for (const statement of children(root)) {
      if (["import_statement", "import_from_statement"].includes(statement.type)) {
        if (statement.descendantsOfType("wildcard_import").length) throw Error("Ambiguous namespace");
        // Escaped paths cannot safely use a partial string_fragment as a module name.
        if (!py && statement.childForFieldName("source")?.text.includes("\\")) continue;
        spec.visit(statement, ctx);
        continue;
      }
      let node = statement;
      if (node.type === "export_statement") {
        if (node.children.some((c) => c?.type === "type")) continue;
        const decl = node.childForFieldName("declaration");
        if (
          decl &&
          ["lexical_declaration", "variable_declaration"].includes(decl.type) &&
          children(decl).some(
            (v) => v.type === "variable_declarator" && v.childForFieldName("name")?.type !== "identifier",
          )
        )
          opaqueExports = true;
        if (
          node.children.some((c) => c?.type === "=") ||
          node
            .descendantsOfType("export_specifier")
            .some((c) => c?.childForFieldName("alias")?.type === "string")
        )
          opaqueExports = true;
        const source = node.childForFieldName("source");
        if (source) {
          const raw = !source.text.includes("\\") && stringNodeText(source);
          const relative = raw && resolveRelative(file, raw);
          const target = relative && resolve(relative, file);
          const clause = children(node).find((c) => c.type === "export_clause");
          const namespace = children(node).find((c) => c.type === "namespace_export");
          if (clause) {
            for (const specifier of children(clause)) {
              if (specifier.type !== "export_specifier" || specifier.children.some((c) => c?.type === "type"))
                continue;
              const name = fieldText(specifier, "name");
              if (name)
                forward(
                  fieldText(specifier, "alias") ?? name,
                  target ? { file: target, name, ...at(specifier) } : null,
                );
            }
          } else if (namespace) {
            const id = children(namespace).find((c) => c.type === "identifier");
            if (id) forward(id.text, target ? { file: target, namespace: true, ...at(id) } : null);
          } else if (node.children.some((c) => c?.type === "*"))
            stars.push(target ? { file: target, ...at(node) } : null);
          continue;
        }
        const declaration = node.childForFieldName("declaration");
        if (node.children.some((c) => c?.type === "default")) {
          const target = declaration ?? node.childForFieldName("value");
          const name = target?.type === "identifier" ? target.text : target && fieldText(target, "name");
          if (!name) exposed.set("default", "");
          if (name) {
            exposed.set("default", name);
            if (target?.type === "identifier") rebindings.set("default", at(target));
          }
        } else {
          const clause = children(node).find((c) => c.type === "export_clause");
          if (clause) {
            for (const item of children(clause)) {
              const name = fieldText(item, "name");
              if (name && !item.children.some((c) => c?.type === "type")) {
                const key = fieldText(item, "alias") ?? name;
                exposed.set(key, name);
                rebindings.set(key, at(item));
              }
            }
          } else spec.visit(node, ctx);
        }
        if (!declaration) continue;
        node = declaration;
      }
      if (node.type === "interface_declaration") {
        const name = fieldText(node, "name");
        if (name) {
          const clause = children(node).find((c) => c.type === "extends_type_clause");
          const base = clause?.namedChildCount === 1 ? clause.firstNamedChild : null;
          if (interfaces.has(name)) heritage.delete(name);
          else if (base?.type === "type_identifier" && !node.childForFieldName("type_parameters"))
            heritage.set(name, { node: base, blocked: new Set() });
          interfaces.add(name);
          if (statement.type === "export_statement" && !statement.children.some((c) => c?.type === "default"))
            exposed.set(name, name);
        }
        continue;
      }
      if (
        node.type === "function_definition" ||
        node.type === "function_declaration" ||
        node.type === "generator_function_declaration"
      )
        define(fieldText(node, "name"), node);
      else if (node.type === "lexical_declaration" && node.firstChild?.type === "const") {
        for (const decl of children(node)) {
          const value = decl.childForFieldName("value");
          const binding = decl.childForFieldName("name");
          if (
            binding?.type === "identifier" &&
            value &&
            ["arrow_function", "function_expression", "function", "generator_function"].includes(value.type)
          )
            define(binding.text, value);
          else {
            names(binding, hidden);
            // Only a directly exported const with a local, named constructor.
            // A cast or explicit annotation could describe a different API.
            const ctor = value?.type === "new_expression" ? value.childForFieldName("constructor") : null;
            if (
              statement.type === "export_statement" &&
              binding?.type === "identifier" &&
              ctor?.type === "identifier" &&
              !decl.childForFieldName("type")
            )
              instances.set(binding.text, {
                file,
                name: ctor.text,
                binding: binding.startIndex,
                declared: true,
                ...at(ctor),
              });
          }
        }
      } else if (!py && (node.type === "class_declaration" || node.type === "abstract_class_declaration")) {
        const owner = fieldText(node, "name");
        if (!owner || owner.length > 200) continue;
        if (classes.has(owner) || bodies.has(owner)) hidden.add(owner);
        const methods: NonNullable<Definition["methods"]> = [];
        classes.set(owner, { file, name: owner, ...at(node.childForFieldName("name")!), methods });
        const slots = classMethods(node, owner);
        const parent = children(node).find((c) => c.type === "class_heritage");
        const base =
          parent &&
          children(parent)
            .map((c) => (c.type === "extends_clause" ? c.childForFieldName("value") : c))
            .find((c) => c?.type === "identifier");
        if (base) {
          // Only a single named type argument, possibly constrained by a
          // named interface. No inference through unions or type expressions.
          const args = base.parent?.childForFieldName("type_arguments");
          const arg = args?.namedChildCount === 1 ? args.firstNamedChild : null;
          let argument = arg?.type === "type_identifier" ? arg : undefined;
          const params = node.childForFieldName("type_parameters");
          if (argument && params) {
            const param = children(params).find((c) => fieldText(c, "name") === argument?.text);
            if (param) {
              const bound = param.childForFieldName("constraint")?.firstNamedChild;
              argument =
                bound?.type === "type_identifier" &&
                !children(params).some((c) => fieldText(c, "name") === bound.text)
                  ? bound
                  : undefined;
            }
          }
          heritage.set(owner, { node: base, blocked: new Set(slots.keys()), argument });
        }
        for (const [key, slot] of slots) {
          if (!slot) continue;
          define(key, slot.body);
          const definition = definitions.get(key);
          if (definition) {
            definition.method = slot.method;
            Object.assign(definition, at(slot.body.childForFieldName("name")!));
            const result = slot.body.childForFieldName("return_type")?.firstNamedChild;
            if (
              slot.method.dispatch === "static" &&
              result?.type === "type_identifier" &&
              result.text === owner &&
              !slot.body.childForFieldName("type_parameters")
            )
              factories.set(key, { file, name: owner, declared: true, ...at(result) });
            methods.push({ ...slot.method, line: definition.line });
          }
        }
      } else {
        // SDKs attach resources to a class after declaring it. A replacement
        // invalidates that static slot, not every method on the prototype.
        const expr = node.type === "expression_statement" ? node.firstNamedChild : null;
        const left = expr?.type === "assignment_expression" ? expr.childForFieldName("left") : null;
        const ref = left?.type === "member_expression" ? left.childForFieldName("object") : null;
        const owner = ref?.type === "identifier" ? classes.get(ref.text) : undefined;
        const property = left?.childForFieldName("property");
        if (owner && property?.type === "property_identifier" && property.text !== "prototype") {
          const key = qualified({ owner: owner.name, member: property.text, dispatch: "static" });
          hidden.add(key);
          heritage.get(owner.name)?.blocked.add(key);
          owner.methods = owner.methods?.filter((method) => qualified(method) !== key);
          const value = expr?.childForFieldName("right");
          if (value) inspect(value, hidden, [], budget);
        } else inspect(node, hidden, [], budget);
      }
    }
    const imported = new Set<string>();
    for (const edge of ctx.edges) {
      if (edge.kind === "exports" && edge.sourceSymbol && edge.targetSymbol)
        exposed.set(edge.sourceSymbol, edge.targetSymbol);
      if (edge.kind === "imports" && edge.sourceSymbol) {
        if (
          imported.has(edge.sourceSymbol) ||
          bodies.has(edge.sourceSymbol) ||
          classes.has(edge.sourceSymbol)
        )
          hidden.add(edge.sourceSymbol);
        imported.add(edge.sourceSymbol);
        if (edge.targetSymbol)
          typeImports.set(edge.sourceSymbol, {
            targetPath: edge.targetPath,
            targetSymbol: edge.targetSymbol,
          });
      }
    }
    for (const id of hidden) {
      definitions.delete(id);
      for (const method of classes.get(id)?.methods ?? []) definitions.delete(qualified(method));
      classes.delete(id);
    }
    for (const [id, instance] of methodOnlyUses(root, instances))
      if (!classes.has(instance.name) || !exposed.has(id)) instances.delete(id);
    for (const [key, position] of rebindings) {
      const name = exposed.get(key)!;
      const alias = ctx.importAliases.get(name);
      if (!alias || hidden.has(name) || definitions.has(name)) continue;
      exposed.delete(key);
      const target = resolve(alias.targetPath, file);
      forward(
        key,
        target
          ? { file: target, name: alias.targetSymbol, namespace: !alias.targetSymbol, ...position }
          : null,
      );
    }
    for (const key of forwards.keys()) {
      if (exposed.delete(key)) forwards.set(key, null);
    }
    function fieldLink(node: Node): FieldLink | undefined {
      const name = node.text;
      if (hidden.has(name)) return;
      const local = classes.has(name) || interfaces.has(name);
      const imported = typeImports.get(name);
      const target = local ? file : imported ? resolve(imported.targetPath, file) : undefined;
      if (target)
        return {
          address: { file: target, name: local ? name : imported!.targetSymbol },
          local,
          site: { file, name, declared: true, ...at(node) },
        };
      return undefined;
    }
    for (const [owner, { node, blocked, argument }] of heritage) {
      const name = node.text;
      const shape = interfaces.has(owner);
      if (hidden.has(name) || (!shape && !classes.has(owner))) continue;
      const local = classes.has(name) || (shape && interfaces.has(name));
      const imported = shape ? typeImports.get(name) : ctx.importAliases.get(name);
      const target = local ? file : imported?.targetSymbol ? resolve(imported.targetPath, file) : undefined;
      if (target)
        bases.set(owner, {
          address: { file: target, name: local ? name : imported!.targetSymbol! },
          local,
          site: { file, name, ...at(node), extends: true },
          blocked,
          argument: argument && fieldLink(argument),
        });
    }
    const objects = py ? undefined : namespaceObjects(root, ctx, hidden, resolve);
    // Match against the original annotation, even when the parser needed
    // width-preserving substitutions for inline TypeScript imports.
    const fields: SourceCalls["fields"] = new Map();
    const typeFields: SourceCalls["typeFields"] = new Map();
    const types = py
      ? new Map()
      : receiverTypes(root, (key, node, parameter) => {
          if (parameter)
            typeFields.set(key, { file, name: parameter.text, declared: true, ...at(parameter) });
          else typeFields.delete(key);
          if (!node || fields.has(key)) {
            fields.set(key, null);
            return;
          }
          const raw = text.slice(node.startIndex, node.endIndex);
          const literal = /^:\s*import\(\s*(['"])(\.[\w@./-]+)\1\s*\)\.([\w$]+)$/.exec(raw);
          if (!literal) return;
          const relative = resolveRelative(file, literal[2]);
          const target = relative && resolve(relative, file);
          if (target)
            fields.set(key, {
              address: { file: target, name: literal[3] },
              local: false,
              site: { file, name: literal[3], declared: true, ...at(node) },
            });
        });
    for (const [key, type] of types) {
      if (key.endsWith("[]")) fields.set(key, null);
      if (
        !type ||
        (!key.endsWith("[]") && fields.has(key)) ||
        (!classes.has(key.split(".")[0]) && !interfaces.has(key.split(".")[0])) ||
        (key.endsWith("()") &&
          !definitions.has(
            qualified({
              owner: key.split(".")[0],
              member: key.slice(key.indexOf(".") + 1, -2),
              dispatch: "instance",
            }),
          ))
      )
        continue;
      const link = fieldLink(type);
      if (link) fields.set(key, link);
    }
    // A declaration of unknown type (including a constructor parameter
    // property) shadows any inherited declaration with that name.
    for (const key of types.keys()) if (!fields.has(key)) fields.set(key, null);
    let ambiguous = false;
    for (const [name, fn] of bodies) {
      if (!definitions.has(name)) continue;
      const shadow = new Set<string>();
      const params = fn.childForFieldName("parameters") ?? fn.childForFieldName("parameter");
      if (py) names(params, shadow);
      else parameterBindings(params, shadow);
      if (fn.type === "function_expression" || fn.type === "function" || fn.type === "generator_function")
        names(fn.childForFieldName("name"), shadow);
      const thisParam = params?.namedChildren.some((p) => p?.childForFieldName("pattern")?.type === "this");
      const caller = thisParam ? undefined : definitions.get(name)?.method;
      const typed = new Map<string, Node>();
      const generics = new Set(
        [fn, fn.parent?.parent].flatMap(
          (node) =>
            node
              ?.childForFieldName("type_parameters")
              ?.namedChildren.map((t) => t?.childForFieldName("name")?.text) ?? [],
        ),
      );
      if (!py && params)
        for (const param of params.namedChildren) {
          const binding = param?.childForFieldName("pattern");
          const type = param?.childForFieldName("type")?.firstNamedChild;
          const owner = type?.type === "generic_type" ? type.childForFieldName("name") : type;
          if (binding?.type === "identifier" && owner?.type === "type_identifier") {
            if (!generics.has(owner.text)) typed.set(binding.text, owner);
          }
        }
      const sites: Node[] = [];
      const inside = new Set<string>();
      const body = fn.childForFieldName("body")!;
      const queue = caller?.dispatch === "instance" && typed.size ? queueRefills(body, typed) : undefined;
      const writes = new Set<string>();
      inspect(body, inside, sites, budget, queue?.accepts, writes, typed);
      for (const id of inside) {
        shadow.add(id);
        typed.delete(id);
      }
      const receivers = py ? undefined : instanceReceivers(body, caller, types, typed, writes);
      for (const site of sites) {
        const callee = py ? site.childForFieldName("function") : tsCallee(site);
        if (!callee) continue;
        const direct = callee.type === "identifier";
        if (!direct && callee.type !== (py ? "attribute" : "member_expression")) continue;
        const ref = direct ? callee : callee.childForFieldName("object");
        if (!py && !direct && ref && callee.text.length <= 200) {
          const member = fieldText(callee, "property");
          if (ref.type === "super" && member && caller) {
            const parent = bases.get(caller.owner);
            if (parent) {
              calls.push({
                file,
                name,
                destination: { ...parent.address, member, dispatch: caller.dispatch },
                local: parent.local,
                ...at(callee),
                spelling: "super." + member,
                via: [parent.site],
              });
              if (calls.length > 2000) throw Error("Too many call sites");
            }
            continue;
          }
          const path =
            ref.type === "member_expression"
              ? fieldReceiver(ref, caller, types, typed, writes, undefined, receivers)
              : undefined;
          const receiver = ref.type === "identifier" ? receivers?.get(ref.startIndex) : path;
          if (receiver?.proof && generics.has(receiver.owner)) continue;
          const ctor = ref.type === "new_expression" ? ref.childForFieldName("constructor") : undefined;
          const self = ref.type === "this" && caller;
          if (
            ref.type === "identifier" &&
            (writes.has(ref.text + ".*") || writes.has(ref.text + "." + member))
          )
            continue;
          const annotation = ref.type === "identifier" ? typed.get(ref.text) : undefined;
          const instance =
            annotation?.text ?? receiver?.owner ?? (ctor?.type === "identifier" ? ctor.text : undefined);
          const owner = self
            ? self.owner
            : (instance ?? (ref.type === "identifier" && classes.has(ref.text) ? ref.text : undefined));
          if (member && owner && (self || (!hidden.has(owner) && !shadow.has(owner)))) {
            const dispatch = self ? self.dispatch : instance ? "instance" : "static";
            const local = classes.has(owner) || (!!receiver?.field && interfaces.has(owner));
            const alias =
              annotation || receiver?.proof ? typeImports.get(owner) : ctx.importAliases.get(owner);
            const target = local ? file : alias?.targetSymbol ? resolve(alias.targetPath, file) : undefined;
            if (target) {
              const refill = annotation && queue?.refills.get(ref.text);
              const destination = {
                refill: refill && caller ? { file, owner: caller.owner, field: refill } : undefined,
                file: target,
                name: local ? owner : alias!.targetSymbol!,
                member,
                dispatch,
                factory: receiver?.factory,
                field: receiver?.field,
              } as Destination;
              const spelling = (ctor ? "new " + owner + "(…)" : (path?.spelling ?? ref.text)) + "." + member;
              calls.push({
                file,
                name,
                destination,
                local,
                ...at(callee),
                spelling,
                ...(annotation
                  ? { via: [{ file, name: owner, parameter: true as const, ...at(annotation) }] }
                  : receiver?.proof
                    ? { via: [{ file, name: owner, declared: true as const, ...at(receiver.proof) }] }
                    : {}),
              });
              if (calls.length > 2000) throw Error("Too many call sites");
            }
            continue;
          }
        }
        const obj = !direct && ref?.type === "identifier" ? objects?.get(ref.text) : undefined;
        if (
          ref?.type !== "identifier" ||
          (!obj && !instances.has(ref.text) && hidden.has(ref.text)) ||
          shadow.has(ref.text) ||
          callee.text.length > 200
        )
          continue;
        const instance = !direct && instances.has(ref.text);
        const local = instance || (direct && definitions.has(ref.text));
        let destination: Destination;
        if (instance) destination = { file, name: ref.text, member: fieldText(callee, "property") };
        else if (local) destination = { file, name: ref.text };
        else if (obj) {
          const property = fieldText(callee, "property");
          if (!property || obj.explicit.has(property)) continue;
          destination = { file: obj.spreads[0].source, name: property, spreads: obj.spreads };
        } else {
          const alias = ctx.importAliases.get(ref.text);
          if (!alias || (direct && !alias.targetSymbol) || (py && !direct && alias.targetSymbol)) continue;
          const member = direct ? alias.targetSymbol : fieldText(callee, py ? "attribute" : "property");
          if (!member) continue;
          const resolved = resolve(alias.targetPath, file);
          if (!resolved) {
            ambiguous = true;
            continue;
          }
          destination =
            !direct && alias.targetSymbol
              ? { file: resolved, name: alias.targetSymbol, member }
              : { file: resolved, name: member };
        }
        const { row, column } = callee.startPosition;
        calls.push({
          file,
          name,
          destination,
          local,
          line: row + 1,
          column: column + 1,
          spelling: direct ? ref.text : ref.text + "." + (destination.member ?? destination.name),
        });
        if (calls.length > 2000) throw Error("Too many call sites");
      }
    }
    return {
      definitions,
      classes,
      factories,
      instances,
      fields,
      typeFields,
      bases,
      exposed,
      forwards,
      stars,
      opaqueExports,
      calls,
      ambiguous,
    };
  } finally {
    parsed.dispose();
  }
}
