import { posix } from "node:path";
import type { Reference } from "./service-map";

// A compact, inert projection of root selections. No parser nodes, variables,
// arguments, aliases or nested object selections survive the file scan.
export type Selection =
  | { field: string; line: number }
  | { spread: string; line: number }
  | { inline: Selection[]; condition?: string; line: number };
export type Origin = { file: string; revision: string };
export type Spread = Origin & { line: number; fragment?: string };
type Operation = { method: string; operation?: string; symbol?: string; selections: Selection[] };
type Fragment = { condition: string; selections: Selection[] };
type Import = { target: string; names?: Set<string> };

export class RootDocument {
  readonly operations: Operation[] = [];
  readonly fragments = new Map<string, Fragment | null>();
  readonly imports: Import[] = [];
  invalidImports = false;

  fragment(name: string, condition: string, selections: Selection[]) {
    this.fragments.set(name, this.fragments.has(name) ? null : { condition, selections });
  }

  // Direct fields don't depend on a successful import. Report them even when
  // another spread cannot be resolved, preserving the original scan priority.
  operation(refs: Reference[], op: Operation) {
    const { selections, ...metadata } = op;
    for (const item of selections) {
      if ("field" in item && refs.length <= 100)
        refs.push({ role: "client", ...metadata, route: item.field, line: item.line });
    }
    const spreads = selections.filter((s) => !("field" in s));
    if (spreads.length) this.operations.push({ ...metadata, selections: spreads });
  }

  // Only leading document comments. This resolves keys in an already filtered
  // index, never filesystem paths. No loose global lookup by fragment name.
  readImports(file: string, header: string) {
    for (const raw of header.split(/\r\n?|\n/)) {
      const line = raw.trim();
      if (!/^#\s*import\b/.test(line)) continue;
      const match =
        line.length < 1024 &&
        /^#\s*import\s+(?:(\*|[_\w]+(?:\s*,\s*[_\w]+)*)\s+from\s+)?(["'])([^"'\\:\0]+\.(?:graphql|gql))\2$/.exec(
          line,
        );
      if (!match || this.imports.length >= 32 || posix.isAbsolute(match[3])) {
        this.invalidImports = true;
        break;
      }
      const target = posix.join(posix.dirname(file.replace(/\\/g, "/")), match[3]);
      if (target.startsWith("../")) {
        this.invalidImports = true;
        break;
      }
      const names = match[1] && match[1] !== "*" ? new Set(match[1].split(/\s*,\s*/)) : undefined;
      this.imports.push({ target, names });
    }
  }
}

interface Unit extends Origin {
  doc: RootDocument;
}
export type FragmentSite = Origin & Reference & { via: Spread[] };

// One project owns one collection. A template or generated Document has its
// own namespace, even when several documents share a JS module.
export class FragmentIndex {
  private readonly files = new Map<string, Unit>();
  private readonly operations: Unit[] = [];
  add(source: Origin, documents: RootDocument[]) {
    for (const doc of documents) {
      const unit = { ...source, doc };
      if (/\.(?:graphql|gql)$/i.test(source.file)) this.files.set(source.file.replace(/\\/g, "/"), unit);
      if (doc.operations.length) this.operations.push(unit);
    }
  }

  private resolve(unit: Unit, name: string) {
    if (unit.doc.invalidImports) return;
    let result = unit.doc.fragments.has(name) ? unit : undefined;
    for (const { target, names } of unit.doc.imports) {
      if (names && !names.has(name)) continue;
      const imported = this.files.get(target);
      if (!imported) return;
      if (!imported.doc.fragments.has(name)) {
        if (names) return;
        continue;
      }
      if (result && result !== imported) return;
      result = imported;
    }
    if (!result) return;
    const fragment = result.doc.fragments.get(name);
    return fragment ? { unit: result, fragment } : undefined;
  }

  expand(emit: (site: FragmentSite, origin: string) => boolean, signal?: AbortSignal) {
    let gaps = 0;
    // Bound even repeated wide documents, import cycles and diamond graphs.
    let remaining = 50000;
    for (const owner of this.operations) {
      for (const { selections, ...op } of owner.doc.operations) {
        signal?.throwIfAborted();
        const seen = new Set<Fragment>();
        const active = new Set<Fragment>();
        let partial = false;
        const walk = (unit: Unit, items: Selection[], via: Spread[]) => {
          const { file, revision } = unit;
          for (const item of items) {
            if (--remaining < 0) {
              partial = true;
              return;
            }
            const { line } = item;
            if ("field" in item) {
              if (!emit({ role: "client", ...op, file, revision, line, via, route: item.field }, owner.file))
                return;
            } else if (via.length >= 12) {
              partial = true;
            } else if ("inline" in item) {
              if (!item.condition || item.condition === op.method)
                walk(unit, item.inline, [...via, { file, revision, line }]);
              else partial = true;
            } else {
              const found = this.resolve(unit, item.spread);
              if (!found || found.fragment.condition !== op.method || active.has(found.fragment)) {
                partial = true;
                continue;
              }
              const { fragment } = found;
              if (seen.has(fragment)) continue;
              seen.add(fragment);
              active.add(fragment);
              walk(found.unit, fragment.selections, [
                ...via,
                { file, revision, line, fragment: item.spread },
              ]);
              active.delete(fragment);
            }
          }
        };
        walk(owner, selections, []);
        if (partial) gaps++;
      }
    }
    return gaps;
  }
}
