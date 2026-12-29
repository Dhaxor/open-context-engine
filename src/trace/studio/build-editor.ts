import type { DocumentView } from "../intelligence";
import type { BuildFiles } from "../build-files";

type Hooks = { save: () => void; change: (text: string) => void };
type Editor = typeof import("./editor");
type Selection = ReturnType<BuildFiles["current"]>;
type BufferState = {
  selection: Selection;
  revision: string;
  editable: boolean;
  scheme?: string;
  node: HTMLDivElement;
  active?: Hooks;
  editor: ReturnType<Editor["open"]>;
};

/** Keep a single detached view for a quick trip to Review. The buffer isn't a
 * file cache. Build always reads through the host before attaching this view.
 * A new selection (including explicit reload/discard) resets undo history. */
export class BuildEditor {
  private last?: BufferState;
  private expiry?: number;

  attach(
    library: Editor,
    container: HTMLElement,
    selection: Selection,
    doc: DocumentView,
    hooks: Hooks,
    conflicted: boolean,
  ) {
    const scheme = document.documentElement.dataset.scheme;
    let current = this.last;
    window.clearTimeout(this.expiry);
    if (
      current &&
      (conflicted ||
        !selection ||
        current.selection?.file !== selection.file ||
        current.selection.line !== selection.line ||
        current.selection.column !== selection.column ||
        current.selection.revision !== selection.revision ||
        current.revision !== doc.revision ||
        current.editable !== doc.editable ||
        current.scheme !== scheme ||
        current.editor.text() !== doc.text)
    ) {
      this.close();
      current = undefined;
    }
    if (!current) {
      const node = document.createElement("div");
      node.className = "build-buffer";
      container.append(node);
      const state: BufferState = {
        selection,
        revision: doc.revision,
        editable: doc.editable,
        scheme,
        node,
        editor: library.open(node, doc, selection?.line ?? 1, () => state.active?.save(), selection?.column, {
          focus: false,
          wrap: true,
          change: (text) => state.active?.change(text),
        }),
      };
      current = this.last = state;
    } else {
      container.append(current.node);
      current.editor.layout();
    }
    const view = current;
    view.active = hooks;
    return {
      readonly: (on: boolean) => {
        if (view.active === hooks) view.editor.readonly(on);
      },
      dispose: () => {
        if (view.active !== hooks) return;
        view.active = undefined;
        view.node.remove();
        if (this.last === view) this.expiry = window.setTimeout(() => this.close(), 60000);
      },
    };
  }
  close() {
    window.clearTimeout(this.expiry);
    const view = this.last;
    this.last = undefined;
    if (view) {
      view.active = undefined;
      view.editor.dispose();
      view.node.remove();
    }
  }
}
