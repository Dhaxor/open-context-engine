import { qualified } from "./class-methods";
import type { FieldLink, SourceCalls, Destination, ForwardSite, Definition } from "./call-sites";

export type Binding = {
  target: Definition;
  via: ForwardSite[];
  // Even a star that does not export the name matters for uniqueness.
  evidence: Set<string>;
};

// undefined means a proven absence. null means unknown or conflicting, and
// must prevent a sibling wildcard from silently winning on incomplete data.
export function bindingResolver(scan: (file: string) => Promise<SourceCalls | undefined>) {
  const cache = new Map<string, Binding | null | undefined>();
  return async (
    address: Destination,
    local = false,
    listMethods = false,
  ): Promise<Binding | null | undefined> => {
    const key = JSON.stringify([
      address.file,
      address.name,
      address.member,
      address.spreads,
      address.dispatch,
      address.factory,
      address.field,
      address.refill,
      local,
      listMethods,
    ]);
    if (cache.has(key)) return cache.get(key);
    let left = 96;
    const evidence = new Set<string>();
    const stack = new Set<string>();
    async function resolve(
      { file, name, member, dispatch, factory, field }: Destination,
      via: ForwardSite[],
      sameFile = false,
      argument?: FieldLink,
    ): Promise<Binding | null | undefined> {
      if (--left < 0 || via.length > 8) return null;
      const pair = JSON.stringify([file, name, member, dispatch, sameFile, field]);
      if (stack.has(pair)) return null;
      const source = await scan(file);
      if (!source) return null;
      evidence.add(file);
      if (sameFile || source.exposed.has(name)) {
        const id = sameFile ? name : source.exposed.get(name)!;
        const instance = source.instances.get(id);
        if (instance && member && !dispatch) {
          const { file, name, line, column } = instance;
          return resolve(
            { file, name, member, dispatch: "instance" },
            [...via, { file, name, line, column, declared: true }],
            true,
          );
        }
        const owner = source.classes.get(id);
        // Interfaces can forward a concrete field type but have no method
        // implementation to jump to. Only classes can supply a target.
        if (
          field &&
          member &&
          (owner || source.bases.has(id) || source.fields.has(id + "." + field.split(".")[0]))
        ) {
          const [first, ...rest] = field.split(".");
          const key = id + "." + first;
          const parameter = argument && rest.length ? source.typeFields.get(key) : undefined;
          const property = parameter ? argument : source.fields.get(key);
          if (!property) {
            const base = source.bases.get(id);
            if (
              first.startsWith("#") ||
              first.endsWith("()") ||
              !base ||
              property === null ||
              base.blocked.has(
                qualified({ owner: id, dispatch: "instance", member: first.replace(/\[\]$/, "") }),
              )
            )
              return null;
            stack.add(pair);
            try {
              return (
                (await resolve(
                  { ...base.address, member, dispatch, field },
                  [...via, base.site],
                  base.local,
                  base.argument,
                )) ?? null
              );
            } finally {
              stack.delete(pair);
            }
          }
          stack.add(pair);
          try {
            return (
              (await resolve(
                { ...property.address, member, dispatch, field: rest.length ? rest.join(".") : undefined },
                parameter ? [...via, property.site, parameter] : [...via, property.site],
                property.local,
              )) ?? null
            );
          } finally {
            stack.delete(pair);
          }
        }
        if (owner) {
          if (!member) return listMethods ? { target: owner, via, evidence } : null;
          if (factory) {
            const key = qualified({ owner: id, member: factory, dispatch: "static" });
            const proof = source.factories.get(key);
            if (!proof || !source.definitions.has(key)) return null;
            via = [...via, proof];
          }
          const target = source.definitions.get(
            qualified({ owner: id, member, dispatch: dispatch ?? "static" }),
          );
          if (target) return { target, via, evidence };
          const base = source.bases.get(id);
          const kind = dispatch ?? "static";
          if (!base || base.blocked.has(qualified({ owner: id, member, dispatch: kind }))) return null;
          stack.add(pair);
          try {
            return (
              (await resolve({ ...base.address, member, dispatch: kind }, [...via, base.site], base.local)) ??
              null
            );
          } finally {
            stack.delete(pair);
          }
        }
        const target = source.definitions.get(id);
        return target && !member ? { target, via, evidence } : null;
      }
      const direct = source.forwards.get(name);
      if (direct === null || (!direct && source.opaqueExports)) return null;
      if (!direct && (name === "default" || !source.stars.length)) return undefined;
      stack.add(pair);
      try {
        let found: Binding | undefined;
        for (const link of direct ? [direct] : source.stars) {
          if (!link || (link.namespace && (!member || dispatch))) return null;
          const next = link.namespace
            ? { file: link.file, name: member! }
            : { file: link.file, name: link.name ?? name, member, dispatch, factory, field };
          const result = await resolve(
            next,
            [...via, { file, name, line: link.line, column: link.column }],
            false,
            argument,
          );
          if (result === null || (!result && direct)) return null;
          if (!result) continue;
          if (found && (result.target.file !== found.target.file || result.target.name !== found.target.name))
            return null;
          found ??= result;
        }
        return found;
      } finally {
        stack.delete(pair);
      }
    }
    let result: Binding | null | undefined;
    if (address.spreads) {
      // Unlike export *, object spread picks the last provider of a key.
      // Never fall through an unreadable module or a non-function export.
      for (const { source, site } of address.spreads) {
        result = await resolve({ file: source, name: address.name }, [site]);
        if (result !== undefined) break;
      }
    } else result = await resolve(address, [], local);
    if (result && address.refill) {
      const fromField = await resolve(
        {
          file: address.refill.file,
          name: address.refill.owner,
          field: address.refill.field + "[]",
          member: address.member,
          dispatch: "instance",
        },
        [],
        true,
      );
      if (
        !fromField ||
        fromField.target.file !== result.target.file ||
        fromField.target.name !== result.target.name ||
        result.via.length + fromField.via.length > 8
      )
        result = null;
      else result = { ...result, via: [...result.via, ...fromField.via] };
    }
    if (cache.size < 8192) cache.set(key, result);
    return result;
  };
}
