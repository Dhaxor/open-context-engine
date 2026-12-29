import type { Node } from "web-tree-sitter";
import { fieldText } from "../core/ast-graph/shared";

export type Dispatch = "static" | "instance";
export type Method = { owner: string; member: string; dispatch: Dispatch };
export function qualified({ owner, member, dispatch }: Method) {
  return owner + (dispatch === "instance" ? ".prototype." : ".") + member;
}

// No runtime reflection. Overload signatures have no body, accessors can
// return arbitrary functions, and computed properties can replace any key.
export function classMethods(node: Node, owner: string) {
  const methods = new Map<string, { method: Method; body: Node } | null>();
  const body = node.childForFieldName("body");
  if (
    !body ||
    node.children.some((c) => c?.type === "decorator") ||
    node.parent?.children.some((c) => c?.type === "decorator")
  )
    return methods;
  let decorated = false;
  for (const child of body.namedChildren) {
    if (!child || child.type === "comment") continue;
    if (child.type === "decorator") {
      decorated = true;
      continue;
    }
    if (child.type === "method_signature" || child.type === "abstract_method_signature") continue;
    const key = child.childForFieldName("name") ?? child.childForFieldName("property");
    // Symbol-keyed members and quoted non-identifiers are common on iterables.
    // Don't drop every unrelated caller in their class. Only named declarations
    // participate. A matching string literal is a competing definition.
    if (key?.type === "string" || key?.type === "computed_property_name") {
      const literal = key.type === "string" ? key : key.firstNamedChild;
      if (literal?.type === "string") {
        const member = literal.text.slice(1, -1);
        if (member.includes("\\")) return new Map<string, never>();
        methods.set(
          qualified({
            owner,
            member,
            dispatch: child.children.some((c) => c?.type === "static") ? "static" : "instance",
          }),
          null,
        );
      }
      decorated = false;
      continue;
    }
    if (key?.type === "property_identifier" && key.text !== "constructor") {
      const method: Method = {
        owner,
        member: key.text,
        dispatch: child.children.some((c) => c?.type === "static") ? "static" : "instance",
      };
      const name = qualified(method);
      const ok =
        !decorated &&
        name.length <= 200 &&
        child.type === "method_definition" &&
        !child.children.some((c) => c && ["get", "set", "decorator"].includes(c.type)) &&
        !!child.childForFieldName("body");
      methods.set(name, ok && !methods.has(name) ? { method, body: child } : null);
    }
    decorated = false;
  }
  return methods;
}

type Receiver = { owner: string; constructed?: Node; proof?: Node; factory?: string; field?: string };
type Slot = { id: number; scope: Node; from: number; hint?: Receiver };
type Annotations = Map<string, Node | null>;

// The only accepted unions are T | null | undefined. Never select one class
// from a union of alternatives, even if only one offers a matching method.
function declaredType(type: Node | null): Node | undefined {
  let current = type?.firstNamedChild;
  while (current?.type === "union_type") {
    const [a, b] = current.namedChildren;
    const absent = (node: Node | null) =>
      node?.type === "literal_type" && ["null", "undefined"].includes(node.text);
    if (absent(a)) current = b;
    else if (absent(b)) current = a;
    else return;
  }
  if (current?.type === "generic_type") current = current.childForFieldName("name");
  return current?.type === "type_identifier" ? current : undefined;
}
function typeNames(node: Node) {
  return new Set(
    node.childForFieldName("type_parameters")?.namedChildren.map((c) => c && fieldText(c, "name")),
  );
}

// Keep the exact type annotation for each source jump. Ignore overload sets,
// bare parameters, shadowing type parameters and dynamic receiver expressions.
export function receiverTypes(root: Node, field: (key: string, type: Node | null, parameter?: Node) => void) {
  const types: Annotations = new Map();
  for (const statement of root.namedChildren) {
    const cls =
      statement?.type === "export_statement" ? statement.childForFieldName("declaration") : statement;
    if (
      !cls ||
      !["interface_declaration", "abstract_class_declaration", "class_declaration"].includes(cls.type)
    )
      continue;
    const owner = fieldText(cls, "name");
    const body = cls.childForFieldName("body");
    if (!owner || !body) continue;
    const generic = typeNames(cls);
    const getters: [string, string][] = [];
    function add(name: string | undefined, type: Node | null, initial?: Node) {
      if (!name) return;
      const key = owner + "." + name;
      const param = type?.firstNamedChild;
      if (!name.endsWith("()") && (!initial || types.has(key)))
        field(
          key,
          type,
          param?.type === "type_identifier" &&
            generic.size === 1 &&
            generic.has(param.text) &&
            !types.has(key)
            ? param
            : undefined,
        );
      if (!name.endsWith("()")) {
        const declared = type?.firstNamedChild;
        const element =
          declared?.type === "array_type"
            ? declared.firstNamedChild
            : declared?.type === "generic_type" &&
                ["Array", "ReadonlyArray"].includes(fieldText(declared, "name") ?? "")
              ? declared.childForFieldName("type_arguments")?.firstNamedChild
              : null;
        const id = element?.type === "generic_type" ? element.childForFieldName("name") : element;
        types.set(
          key + "[]",
          id?.type === "type_identifier" && !generic.has(id.text) && !types.has(key) ? id : null,
        );
      }
      const value = initial ?? declaredType(type);
      types.set(key, value && !generic.has(value.text) && !types.has(key) ? value : null);
    }
    for (const item of body.namedChildren) {
      if (!item || item.children.some((c) => c?.type === "static")) continue;
      const key = fieldText(item, "name");
      if (item.type === "public_field_definition" || item.type === "property_signature") {
        const type = item.childForFieldName("type");
        const value = item.childForFieldName("value");
        const ctor =
          !type && value?.type === "new_expression" ? value.childForFieldName("constructor") : null;
        add(
          key,
          type,
          ctor?.type === "identifier" && !item.children.some((c) => c?.type === "decorator")
            ? ctor
            : undefined,
        );
        continue;
      }
      if (item.type !== "method_definition" && item.type !== "method_signature") continue;
      if (key && item.children.some((c) => c?.type === "get" || c?.type === "set")) {
        const ret = item.childForFieldName("body");
        const statement = ret?.namedChildCount === 1 ? ret.firstNamedChild : null;
        const access = statement?.type === "return_statement" ? statement.firstNamedChild : null;
        const property =
          access?.type === "member_expression" && access.childForFieldName("object")?.type === "this"
            ? fieldText(access, "property")
            : undefined;
        if (
          property &&
          !item.childForFieldName("return_type") &&
          !body.namedChildren.some((c) => c?.type === "decorator") &&
          item.children.some((c) => c?.type === "get")
        )
          getters.push([owner + "." + key, owner + "." + property]);
        else add(key, null);
        continue;
      }
      if (key === "constructor") {
        for (const param of item.childForFieldName("parameters")?.namedChildren ?? []) {
          if (param?.children.some((c) => c?.type === "accessibility_modifier" || c?.type === "readonly"))
            add(fieldText(param, "pattern"), param.childForFieldName("type"));
        }
      } else if (key)
        add(
          key + "()",
          typeNames(item).has(declaredType(item.childForFieldName("return_type"))?.text)
            ? null
            : item.childForFieldName("return_type"),
        );
    }
    for (const [key, source] of getters) types.set(key, types.has(key) ? null : (types.get(source) ?? null));
  }
  return types;
}
// Only follow named fields on a known instance or typed parameter. Keep the
// spelling free of comments and literal values. The binder resolves any suffix
// in the module owning its type declaration, never the caller's import scope.
export function fieldReceiver(
  value: Node,
  caller: Method | undefined,
  types: Annotations,
  parameters: ReadonlyMap<string, Node>,
  writes: ReadonlySet<string>,
  pick?: string,
  locals?: ReadonlyMap<number, Receiver>,
): (Receiver & { spelling: string }) | undefined {
  const parts = pick ? [pick] : [];
  let root: Node | null = value;
  while (root?.type === "member_expression" || root?.type === "non_null_expression") {
    if (root.type === "non_null_expression") {
      root = root.firstNamedChild;
      continue;
    }
    const key = root.childForFieldName("property");
    if (
      !key ||
      !["property_identifier", "private_property_identifier"].includes(key.type) ||
      parts.length >= 4
    )
      return;
    parts.unshift(key.text);
    root = root.childForFieldName("object");
  }
  if (!root || !parts.length) return;
  const local = root.type === "identifier" ? locals?.get(root.startIndex) : undefined;
  let proof = root.type === "identifier" ? (parameters.get(root.text) ?? local?.constructed) : undefined;
  const self = root.type === "this" && caller?.dispatch === "instance";
  if (writes.has(root.text + ".*") || writes.has(root.text + "." + parts[0])) return;
  let owner = self ? caller.owner : proof?.text;
  if (!owner) return;
  const spelling = [root.text, ...parts].join(".");
  for (let i = 0; i < parts.length; i++) {
    const next = types.get(owner + "." + parts[i]);
    if (!next) return { owner, proof, spelling, field: parts.slice(i).join(".") };
    owner = next.text;
    proof = next;
  }
  return { owner, proof, spelling };
}

function contextType(value: Node, owner: string, types: Annotations) {
  const invoke = value.type === "call_expression";
  const access = invoke ? value.childForFieldName("function") : value;
  if (access?.type !== "member_expression") return;
  const ref = access.childForFieldName("object");
  const key = fieldText(access, "property");
  if (!ref || !key) return;
  let current: string | undefined = owner;
  if (ref.type === "member_expression" && ref.childForFieldName("object")?.type === "this")
    current = types.get(owner + "." + fieldText(ref, "property"))?.text;
  else if (ref.type !== "this") return;
  if (current) return types.get(current + "." + key + (invoke ? "()" : "")) ?? undefined;
  return undefined;
}

// Keep the declared parameter as a candidate when it is refilled from a
// destructured array field. Binding still has to prove that the element
// type leads to the very same method, including across a base class.
export function queueRefills(body: Node, parameters: ReadonlyMap<string, Node>) {
  const fields = new Map<string, number>();
  const refills = new Map<string, string>();
  if (parameters.size && body.type === "statement_block") {
    for (const stmt of body.namedChildren) {
      if (stmt?.type !== "lexical_declaration" || stmt.firstChild?.type !== "const") continue;
      for (const decl of stmt.namedChildren) {
        if (decl?.childForFieldName("value")?.type !== "this") continue;
        const obj = decl.childForFieldName("name");
        if (obj?.type !== "object_pattern") continue;
        for (const prop of obj.namedChildren)
          if (prop?.type === "shorthand_property_identifier_pattern") fields.set(prop.text, decl.endIndex);
      }
    }
  }
  // A nested declaration (including a loop or catch binding) could refer
  // to a different collection. Only accept a single unambiguous spelling.
  if (fields.size)
    for (const node of body.descendantsOfType([
      "variable_declarator",
      "catch_clause",
      "for_in_statement",
      "assignment_expression",
      "augmented_assignment_expression",
      "function_declaration",
      "class_declaration",
    ])) {
      if (!node) continue;
      const lhs =
        node.childForFieldName("name") ??
        node.childForFieldName("left") ??
        node.childForFieldName("parameter");
      if (!lhs) continue;
      if (fields.has(lhs.text)) fields.delete(lhs.text);
      if (lhs.type === "object_pattern" || lhs.type === "array_pattern")
        for (const id of lhs.descendantsOfType(["identifier", "shorthand_property_identifier_pattern"])) {
          if (id && fields.get(id.text) !== node.endIndex) fields.delete(id.text);
        }
    }
  function accepts(assignment: Node) {
    if (!fields.size) return false;
    const left = assignment.childForFieldName("left");
    if (left?.type !== "identifier" || !parameters.has(left.text)) return false;
    const unwrap = (expression: Node | null) => {
      while (expression?.type === "non_null_expression" || expression?.type === "parenthesized_expression")
        expression = expression.firstNamedChild;
      return expression;
    };
    let value = unwrap(assignment.childForFieldName("right"));
    if (
      value?.type === "binary_expression" &&
      fieldText(value, "left") === left.text &&
      ["||", "??"].includes(fieldText(value, "operator") ?? "")
    )
      value = unwrap(value.childForFieldName("right"));
    const access = value?.type === "call_expression" ? value.childForFieldName("function") : null;
    const array =
      value?.type === "subscript_expression"
        ? value.childForFieldName("object")
        : access?.type === "member_expression" &&
            ["pop", "shift", "at"].includes(fieldText(access, "property") ?? "")
          ? access.childForFieldName("object")
          : null;
    if (array?.type !== "identifier" || (fields.get(array.text) ?? Infinity) > assignment.startIndex)
      return false;
    if (refills.has(left.text) && refills.get(left.text) !== array.text) return false;
    refills.set(left.text, array.text);
    return true;
  }
  return { refills, accepts };
}

// Resolve only within the lexical block that declares a local. A mutation or
// escape invalidates later calls. Nested lexical scopes can reuse a name.
export function instanceReceivers(
  body: Node,
  caller: Method | undefined,
  types: Annotations,
  parameters: Map<string, Node>,
  writes: ReadonlySet<string>,
) {
  const locals = new Map<string, Slot[]>();
  const overflow = new Set<string>();
  const receivers = new Map<number, Receiver>();
  if (body.type !== "statement_block") return receivers;
  for (const decl of body.descendantsOfType("variable_declarator")) {
    if (!decl) continue;
    const line = decl.parent,
      scope = line?.parent;
    if (scope?.type !== "statement_block" || line?.type !== "lexical_declaration") continue;
    const id = decl.childForFieldName("name"),
      value = decl.childForFieldName("value");
    const isConst = line.firstChild?.type === "const";
    const declared = decl.childForFieldName("type");
    const slot = (binding: Node, hint?: Receiver) => {
      const slots = locals.get(binding.text) ?? [];
      if (slots.length < 32) slots.push({ id: binding.startIndex, scope, from: decl.endIndex, hint });
      else overflow.add(binding.text);
      locals.set(binding.text, slots);
    };
    if (isConst && !declared && value && id?.type === "object_pattern") {
      for (const entry of id.namedChildren) {
        const shorthand = entry?.type === "shorthand_property_identifier_pattern";
        const key = shorthand ? entry : entry?.childForFieldName("key");
        const binding = shorthand ? entry : entry?.childForFieldName("value");
        if (
          !binding ||
          !key ||
          (!shorthand &&
            (entry?.type !== "pair_pattern" ||
              key.type !== "property_identifier" ||
              binding.type !== "identifier"))
        )
          continue;
        const hint = fieldReceiver(value, caller, types, parameters, writes, key.text);
        slot(binding, hint);
      }
      continue;
    }
    if (id?.type !== "identifier") continue;
    if (isConst && !declared && value) {
      const hint = fieldReceiver(value, caller, types, parameters, writes);
      if (hint) {
        slot(id, hint);
        continue;
      }
    }
    const ctor =
      isConst && !declared && value?.type === "new_expression"
        ? value.childForFieldName("constructor")
        : null;
    let field: string | undefined;
    let proof = declared
      ? declaredType(declared)
      : isConst && value?.type === "call_expression" && caller?.dispatch === "instance"
        ? contextType(value, caller.owner, types)
        : undefined;
    const call =
      isConst && !declared && value?.type === "call_expression" ? value.childForFieldName("function") : null;
    const qualifier = call?.type === "member_expression" ? call.childForFieldName("object") : null;
    // Follow a typed field into its class in a different module. Resolve
    // the method's declared return there, in the declaration's import scope.
    if (
      !proof &&
      caller?.dispatch === "instance" &&
      qualifier?.type === "member_expression" &&
      qualifier.childForFieldName("object")?.type === "this" &&
      call
    ) {
      const returnedBy = fieldText(call, "property");
      const source = types.get(caller.owner + "." + fieldText(qualifier, "property"));
      if (source && returnedBy) {
        proof = source;
        field = returnedBy + "()";
      }
    }
    const factory = qualifier?.type === "identifier" && call ? fieldText(call, "property") : undefined;
    const owner =
      proof?.text ?? (ctor?.type === "identifier" ? ctor.text : factory ? qualifier?.text : undefined);
    if (!owner) {
      // An unresolved binding shadows an outer receiver even before its
      // initializer. Its uses do not invalidate the outer value either.
      slot(id);
      continue;
    }
    slot(id, {
      owner,
      proof,
      factory,
      field,
      constructed: ctor?.type === "identifier" && !proof ? ctor : undefined,
    });
  }
  // Never infer from a partial set of scopes for the same name.
  for (const [name, slots] of locals) {
    if (overflow.has(name) || !slots.some((slot) => slot.hint)) locals.delete(name);
  }
  if (!locals.size) return receivers;
  for (const id of body.descendantsOfType([
    "identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
    "type_identifier",
  ])) {
    if (!id) continue;
    const slots = locals.get(id.text);
    if (!slots || slots.some((s) => s.id === id.startIndex)) continue;
    // Statement blocks containing a use are nested. Choose the innermost
    // declaration before checking its initializer or mutation state. An
    // invalid inner proof must never fall back to the outer receiver.
    let declared: Slot | undefined;
    let ambiguous = false;
    for (const slot of slots) {
      if (slot.scope.startIndex > id.startIndex || slot.scope.endIndex < id.endIndex) continue;
      if (!declared || slot.scope.startIndex > declared.scope.startIndex) {
        declared = slot;
        ambiguous = false;
      } else if (slot.scope.startIndex === declared.scope.startIndex) {
        ambiguous = true;
      }
    }
    if (!declared?.hint || ambiguous || id.startIndex < declared.from) continue;
    const access = id.parent;
    const only = declared.hint;
    // A fresh instance can be supplied to another constructor or stored on
    // this instance under its exact declared type. Unknown calls, rebinding
    // and writes through the local still end the inference.
    if (only.constructed && id.type === "identifier") {
      if (access?.type === "arguments" && access.parent?.type === "new_expression") continue;
      if (
        access?.type === "assignment_expression" &&
        access.childForFieldName("right")?.id === id.id &&
        caller?.dispatch === "instance"
      ) {
        const left = access.childForFieldName("left");
        if (
          left?.type === "member_expression" &&
          left.childForFieldName("object")?.type === "this" &&
          types.get(caller.owner + "." + fieldText(left, "property"))?.text === only.owner
        )
          continue;
      }
      if (access?.type === "member_expression" && access.childForFieldName("object")?.id === id.id) {
        let outer = access;
        for (
          let depth = 0;
          depth < 4 &&
          outer.parent?.type === "member_expression" &&
          outer.parent.childForFieldName("object")?.id === outer.id;
          depth++
        )
          outer = outer.parent;
        if (
          outer.parent?.type === "call_expression" &&
          outer.parent.childForFieldName("function")?.id === outer.id
        ) {
          receivers.set(id.startIndex, only);
          continue;
        }
      }
    }
    if (
      access?.type === "member_expression" &&
      access.childForFieldName("object")?.id === id.id &&
      access.parent?.type === "binary_expression" &&
      ["===", "!=="].includes(access.parent.childForFieldName("operator")?.text ?? "")
    )
      continue;
    // A truthiness or null check cannot expose the receiver to other code.
    if (
      (access?.type === "unary_expression" && access.firstChild?.type === "!") ||
      (access?.type === "parenthesized_expression" &&
        access.parent?.childForFieldName("condition")?.id === access.id) ||
      (access?.type === "ternary_expression" && access.childForFieldName("condition")?.id === id.id) ||
      (access?.type === "binary_expression" &&
        ["===", "!==", "==", "!=", "&&", "instanceof"].includes(
          access.childForFieldName("operator")?.text ?? "",
        )) ||
      (access?.type === "arguments" && only.proof && access.parent?.type === "call_expression")
    )
      continue;
    if (
      id.type !== "identifier" ||
      access?.type !== "member_expression" ||
      access.childForFieldName("object")?.id !== id.id ||
      access.parent?.type !== "call_expression" ||
      access.parent.childForFieldName("function")?.id !== access.id
    ) {
      declared.from = Infinity;
    } else receivers.set(id.startIndex, only);
  }
  return receivers;
}
