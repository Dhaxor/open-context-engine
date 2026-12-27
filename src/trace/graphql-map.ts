import { Kind, parse, print, type TypeNode, type SelectionSetNode } from "graphql/language";
import type { Node } from "web-tree-sitter";
import type { ParserPool } from "../core/ast-graph-shared";
import { bindings, members, word } from "./generated-map";
import { RootDocument, type Selection } from "./graphql-fragments";
import type { Reference } from "./service-map";

const roots = { query: "Query", mutation: "Mutation", subscription: "Subscription" };
const rootNames = new Set(Object.values(roots));
const simple = (name?: string) => (name && /^[_A-Za-z][_0-9A-Za-z]{0,99}$/.test(name) ? name : undefined);
function typeName(type: TypeNode) {
  const value = print(type);
  return value.length <= 120 ? value : undefined;
}

// Only field names and types leave this function. Arguments, defaults,
// directives, descriptions and variable values may contain private data.
function selections(set: SelectionSetNode, offset: number, depth = 0): Selection[] {
  if (depth > 32) throw Error("Too many nested inline fragments.");
  const found: Selection[] = [];
  for (const item of set.selections) {
    if (item.kind === Kind.INLINE_FRAGMENT) {
      found.push({
        inline: selections(item.selectionSet, offset, depth + 1),
        condition: item.typeCondition?.name.value,
        line: offset + item.loc!.startToken.line,
      });
      continue;
    }
    const value = simple(item.name.value);
    if (!value) continue;
    const line = offset + item.name.loc!.startToken.line;
    if (item.kind === Kind.FRAGMENT_SPREAD) found.push({ spread: value, line });
    else if (!value.startsWith("__")) found.push({ field: value, line });
  }
  return found;
}

function documentSites(
  text: string,
  offset: number,
  refs: Reference[],
  units: RootDocument[],
  file?: string,
) {
  const doc = parse(text, { maxTokens: 20000 });
  const unit = new RootDocument();
  if (file) unit.readImports(file, text.slice(0, doc.definitions[0].loc!.start));
  units.push(unit);
  for (const def of doc.definitions) {
    if (refs.length > 100) break;
    if (def.kind === Kind.OPERATION_DEFINITION) {
      unit.operation(refs, {
        method: roots[def.operation],
        operation: simple(def.name?.value),
        selections: selections(def.selectionSet, offset),
      });
    } else if (def.kind === Kind.FRAGMENT_DEFINITION && simple(def.name.value)) {
      unit.fragment(def.name.value, def.typeCondition.name.value, selections(def.selectionSet, offset));
    } else if (
      (def.kind === Kind.OBJECT_TYPE_DEFINITION || def.kind === Kind.OBJECT_TYPE_EXTENSION) &&
      rootNames.has(def.name.value)
    ) {
      for (const field of def.fields ?? []) {
        if (!simple(field.name.value)) continue;
        const input = (field.arguments ?? [])
          .map((a) => typeName(a.type))
          .filter(Boolean)
          .join(", ");
        refs.push({
          role: "contract",
          method: def.name.value,
          route: field.name.value,
          line: offset + field.name.loc!.startToken.line,
          input: input && input.length <= 200 ? input : undefined,
          output: typeName(field.type),
        });
        if (refs.length > 100) return;
      }
    }
  }
}
function property(node: Node) {
  const key = node.childForFieldName(node.type === "method_definition" ? "name" : "key");
  return key?.type === "property_identifier" ? simple(key.text) : undefined;
}
function resolverSites(object: Node, refs: Reference[]) {
  for (const pair of object.namedChildren) {
    if (!pair || pair.type !== "pair") continue;
    const method = property(pair);
    const fields = pair.childForFieldName("value");
    if (!method || !rootNames.has(method) || fields?.type !== "object") continue;
    for (const field of fields.namedChildren) {
      if (!field) continue;
      const route = property(field);
      if (!route) continue;
      const value = field.childForFieldName("value");
      if (
        field.type !== "method_definition" &&
        (!value || !["identifier", "arrow_function", "function", "function_expression"].includes(value.type))
      )
        continue;
      refs.push({ role: "handler", method, route, line: field.startPosition.row + 1 });
      if (refs.length > 100) return;
    }
  }
}

function generatedName(node?: Node) {
  const pair = members(node);
  if (word(pair?.get("kind")) === "Name") return word(pair?.get("value"));
  return undefined;
}
function condition(node?: Node) {
  const named = members(node);
  if (word(named?.get("kind")) === "NamedType") return generatedName(named?.get("name"));
  return undefined;
}
function generatedSelections(node?: Node, depth = 0): Selection[] {
  if (depth > 32) throw Error("Too many nested inline fragments.");
  const set = members(node);
  const items = set?.get("selections");
  const found: Selection[] = [];
  if (word(set?.get("kind")) !== "SelectionSet" || items?.type !== "array") return found;
  for (const item of items.namedChildren) {
    if (!item) continue;
    const selection = members(item);
    const kind = word(selection?.get("kind"));
    if (!selection) continue;
    if (kind === "InlineFragment") {
      const type = condition(selection.get("typeCondition"));
      if (!type && selection.has("typeCondition")) continue;
      found.push({
        inline: generatedSelections(selection.get("selectionSet"), depth + 1),
        condition: type,
        line: item.startPosition.row + 1,
      });
    } else if (kind === "Field" || kind === "FragmentSpread") {
      const name = generatedName(selection.get("name"));
      const value = members(selection.get("name"))?.get("value");
      if (!name || !value) continue;
      const line = value.startPosition.row + 1;
      if (kind === "FragmentSpread") found.push({ spread: name, line });
      else if (!name.startsWith("__")) found.push({ field: name, line });
    }
  }
  return found;
}

function documents(root: Node, refs: Reference[], units: RootDocument[]) {
  for (const [symbol, object] of bindings(root).names) {
    const doc = members(object);
    if (word(doc?.get("kind")) !== "Document") continue;
    const definitions = doc?.get("definitions");
    if (definitions?.type !== "array") continue;
    const unit = new RootDocument();
    units.push(unit);
    for (const def of definitions.namedChildren) {
      const op = members(def);
      if (!op) continue;
      const operation = generatedName(op.get("name"));
      if (op.has("name") && !operation) continue;
      if (word(op.get("kind")) === "FragmentDefinition") {
        const type = condition(op.get("typeCondition"));
        if (type && operation) unit.fragment(operation, type, generatedSelections(op.get("selectionSet")));
      } else if (word(op.get("kind")) === "OperationDefinition") {
        const kind = word(op.get("operation"));
        if (kind !== "query" && kind !== "mutation" && kind !== "subscription") continue;
        unit.operation(refs, {
          method: roots[kind],
          operation,
          symbol,
          selections: generatedSelections(op.get("selectionSet")),
        });
        if (refs.length > 100) return;
      }
    }
  }
}
export async function graphqlReferences(
  pool: ParserPool,
  file: string,
  text: string,
  units: RootDocument[] = [],
) {
  const refs: Reference[] = [];
  if (/\.(?:graphql|gql)$/i.test(file)) {
    documentSites(text, 0, refs, units, file);
    return refs;
  }
  const generated =
    (text.includes("OperationDefinition") || text.includes("FragmentDefinition")) &&
    text.includes("Document");
  if (!generated && !/\b(?:gql|graphql|resolvers|typeDefs)\b/.test(text)) return refs;
  const parsed = await pool.parseFile(file, text);
  if (!parsed) throw Error("Cannot parse GraphQL source.");
  try {
    const root = parsed.tree.rootNode;
    if (root.hasError || root.descendantCount > 80000) throw Error("Unsupported GraphQL source.");
    if (generated) documents(root, refs, units);
    for (const node of root.descendantsOfType(["variable_declarator", "call_expression"])) {
      if (!node || refs.length > 100) break;
      let literal: Node | null;
      if (node.type === "variable_declarator") {
        const name = node.childForFieldName("name")?.text;
        const value = node.childForFieldName("value");
        if (name === "resolvers" && value?.type === "object") resolverSites(value, refs);
        if (name !== "typeDefs") continue;
        literal = value;
      } else {
        const fn = node.childForFieldName("function");
        if (fn?.type !== "identifier" || !["gql", "graphql"].includes(fn.text)) continue;
        const args = node.childForFieldName("arguments");
        literal = args?.type === "arguments" ? args.firstNamedChild : args;
      }
      if (
        literal?.type !== "template_string" ||
        literal.text.includes("\\") ||
        literal.descendantsOfType("template_substitution").length
      )
        continue;
      documentSites(literal.text.slice(1, -1), literal.startPosition.row, refs, units);
    }
    return refs;
  } finally {
    parsed.dispose();
  }
}
