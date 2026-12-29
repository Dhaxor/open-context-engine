import type { DocumentView } from "./intelligence";
export type BufferFile = { doc: DocumentView; text: string };
type Listener = () => void;

/** In-memory editor drafts belong to a single worktree in a single tab.
 * Save always uses the revision the user edited, even after remount. */
export class BuildFiles {
  private changed = new Set<Listener>();
  private version = 0;
  private drafts = new Map<string, BufferFile>();
  private saving = new Set<string>();
  private errors = new Map<string, string>();
  private location?: { file: string; line: number; revision?: string; column?: number };
  current() {
    return this.location;
  }
  select(file: string, line = 1, anchor?: { revision: string; column?: number }) {
    this.location = { file, line, ...anchor };
    this.emit();
  }
  subscribe = (listener: Listener) => {
    this.changed.add(listener);
    return () => {
      this.changed.delete(listener);
    };
  };
  snapshot = () => this.version;
  private emit() {
    this.version++;
    for (const listener of this.changed) listener();
  }
  keys() {
    return [...this.drafts.keys()];
  }
  get(path: string) {
    return this.drafts.get(path);
  }
  dirty() {
    return this.drafts.size > 0 || this.saving.size > 0;
  }
  isSaving(path: string) {
    return this.saving.has(path);
  }
  error(path: string) {
    return this.errors.get(path);
  }
  edit(base: DocumentView, text: string) {
    const file = base.path;
    if (!base.editable || this.saving.has(file)) return;
    const previous = this.drafts.get(file);
    if (previous && previous.doc.revision !== base.revision) throw Error("Reopen this draft before editing.");
    if (text === base.text) {
      if (previous) this.discard(file);
      return;
    }
    this.drafts.set(file, { doc: base, text });
    // A keystroke after the first must not re-render the workspace.
    if (!previous) this.emit();
  }
  discard(file: string) {
    if (this.isSaving(file)) return;
    this.drafts.delete(file);
    this.errors.delete(file);
    this.emit();
  }
  async save(
    file: string,
    write: (input: {
      file: string;
      revision: string;
      text: string;
    }) => Promise<DocumentView & { warning?: string }>,
  ) {
    const record = this.get(file);
    if (!record || this.isSaving(file)) return;
    this.saving.add(file);
    this.errors.delete(file);
    this.emit();
    try {
      const doc = await write({ file, revision: record.doc.revision, text: record.text });
      if (doc.path !== file || doc.text !== record.text)
        throw Error("Check the file on disk. Draft retained.");
      this.drafts.delete(file);
      if (this.location?.file === file && this.location.revision === record.doc.revision)
        this.location = { ...this.location, revision: doc.revision };
      if (doc.warning) this.errors.set(file, doc.warning);
      return doc;
    } catch (error) {
      this.errors.set(file, error instanceof Error ? error.message : "Save failed. Draft retained.");
      return undefined;
    } finally {
      this.saving.delete(file);
      this.emit();
    }
  }
}

export class BuildBook {
  private sessions = new Map<string, BuildFiles>();
  private listeners = new Set<Listener>();
  private readonly update = () => {
    for (const notify of this.listeners) notify();
  };
  subscribe = (notify: Listener) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  hasDrafts = () => this.dirty();
  at(id: string) {
    if (!this.sessions.has(id)) {
      const files = new BuildFiles();
      files.subscribe(this.update);
      this.sessions.set(id, files);
    }
    return this.sessions.get(id)!;
  }
  dirtySessions() {
    return [...this.sessions].filter(([, files]) => files.dirty()).map(([address]) => address);
  }
  dirty(id?: string) {
    return id ? !!this.sessions.get(id)?.dirty() : [...this.sessions.values()].some((s) => s.dirty());
  }
  close(id: string) {
    if (!this.dirty(id)) this.sessions.delete(id);
  }
}
