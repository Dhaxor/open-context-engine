export class Position { constructor(public line: number, public character: number) {} }
export class Range { constructor(public start: Position, public end: Position) {} }
export class Uri {
  constructor(public fsPath: string, public scheme = "file", public path = fsPath) {}
  static file(p: string) { return new Uri(p, "file", p); }
  static from(v: { scheme: string; path: string }) { return new Uri(v.path, v.scheme, v.path); }
}
export class WorkspaceEdit {
  ops: any[] = [];
  createFile(uri: Uri, options?: any) { this.ops.push({ type: "createFile", uri, options }); }
  insert(uri: Uri, position: Position, text: string) { this.ops.push({ type: "insert", uri, position, text }); }
  replace(uri: Uri, range: Range, text: string) { this.ops.push({ type: "replace", uri, range, text }); }
  deleteFile(uri: Uri, options?: any) { this.ops.push({ type: "deleteFile", uri, options }); }
}
export class EventEmitter<T> { listeners: ((v: T) => void)[] = []; event = (fn: (v: T) => void) => { this.listeners.push(fn); return { dispose() {} }; }; fire(v: T) { this.listeners.forEach(fn => fn(v)); } dispose() { this.listeners = []; } }
export class CancellationError extends Error {}
export class TreeItem { constructor(public label: string, public collapsibleState?: number) {} }
export enum TreeItemCollapsibleState { None = 0 }
export enum StatusBarAlignment { Left = 1, Right = 2 }
export enum ProgressLocation { Window = 10, Notification = 15 }
export enum ConfigurationTarget { Global = 1, Workspace = 2 }
export const workspace: any = {
  workspaceFolders: [], textDocuments: [], visibleTextEditors: [],
  _config: new Map<string, any>(), _providers: new Map<string, any>(), _files: new Map<string, string>(), _stats: new Set<string>(),
  _configListeners: [] as ((e: any) => void)[],
  onDidChangeConfiguration: (fn: (e: any) => void) => { workspace._configListeners.push(fn); return { dispose() {} }; },
  /** Test helper: fire a configuration change for the given keys. */
  _fireConfig: (...keys: string[]) => { for (const fn of workspace._configListeners) fn({ affectsConfiguration: (s: string) => keys.some(k => k === s || k.startsWith(s + ".")) }); },
  getConfiguration: () => ({
    get: (k: string, d?: any) => workspace._config.has(k) ? workspace._config.get(k) : d,
    has: (k: string) => workspace._config.has(k),
    // model-settings.ts explicitSetting() reads inspect() — flat values act as workspace-level
    inspect: (k: string) => (workspace._config.has(k) ? { key: k, workspaceValue: workspace._config.get(k) } : undefined),
    update: async (k: string, v: any) => workspace._config.set(k, v),
  }),
  registerTextDocumentContentProvider: (scheme: string, provider: any) => { workspace._providers.set(scheme, provider); return { dispose() { workspace._providers.delete(scheme); } }; },
  fs: {
    readFile: async (uri: Uri) => new TextEncoder().encode(workspace._files.get(uri.fsPath) ?? ""),
    stat: async (uri: Uri) => { if (!workspace._stats.has(uri.fsPath) && !workspace._files.has(uri.fsPath)) throw new Error("ENOENT"); return {}; },
    createDirectory: async () => {},
  },
  // Like VS Code, an applied text edit leaves the document dirty until saved;
  // `_saves` records which paths a save actually reached.
  _dirty: new Set<string>(), _saves: [] as string[],
  openTextDocument: async (uri: Uri) => ({
    uri,
    get isDirty() { return workspace._dirty.has(uri.fsPath); },
    save: async () => { workspace._dirty.delete(uri.fsPath); workspace._saves.push(uri.fsPath); return workspace._saveResult ?? true; },
    getText: () => workspace._files.get(uri.fsPath) ?? "", lineCount: 1, lineAt: () => ({ range: { end: new Position(0, (workspace._files.get(uri.fsPath) ?? "").length) } }),
  }),
  applyEdit: async (edit: WorkspaceEdit) => { workspace._lastEdit = edit; for (const op of edit.ops) { if (op.type === "deleteFile") { workspace._files.delete(op.uri.fsPath); workspace._stats.delete(op.uri.fsPath); } if (op.type === "insert" || op.type === "replace") { workspace._files.set(op.uri.fsPath, op.text); workspace._dirty.add(op.uri.fsPath); } if (op.type === "createFile") workspace._stats.add(op.uri.fsPath); } return workspace._applyEditResult ?? true; },
};
export const window: any = {
  activeTextEditor: undefined, visibleTextEditors: [],
  // `_messages` records toasts; `_pick` is the button the "user" clicks.
  _messages: [] as { level: string; message: string; actions: string[] }[], _pick: undefined as string | undefined,
  showWarningMessage: async (message: string, ...actions: any[]) => { window._messages.push({ level: "warn", message, actions: actions.filter(a => typeof a === "string") }); return window._pick; },
  showInformationMessage: async (message: string, ...actions: any[]) => { window._messages.push({ level: "info", message, actions: actions.filter(a => typeof a === "string") }); return window._pick; },
  withProgress: async (_options: any, task: (...args: any[]) => any) => task({ report() {} }, { isCancellationRequested: false }),
  state: { focused: true },
  _stateListeners: [] as ((s: { focused: boolean }) => void)[],
  onDidChangeWindowState: (fn: (s: { focused: boolean }) => void) => { window._stateListeners.push(fn); return { dispose() {} }; },
  /** Test helper: the user goes to this window, or leaves it. */
  _focus: (focused: boolean) => { window.state.focused = focused; for (const fn of window._stateListeners) fn({ focused }); },
  onDidChangeActiveTextEditor: () => ({ dispose() {} }),
  onDidChangeTextEditorSelection: () => ({ dispose() {} }),
};
export const commands: any = {
  _calls: [] as any[],
  /** Test hook: per-command behaviour, e.g. a fake terminal copySelection. */
  _handlers: new Map<string, (...args: any[]) => any>(),
  executeCommand: async (...args: any[]) => { commands._calls.push(args); return commands._handlers.get(args[0])?.(...args.slice(1)); },
};
export enum DiagnosticSeverity { Error = 0, Warning = 1, Information = 2, Hint = 3 }
export class CodeActionKind { static readonly QuickFix = new CodeActionKind("quickfix"); constructor(public readonly value: string) {} }
export class CodeAction { diagnostics?: any[]; command?: any; constructor(public title: string, public kind?: CodeActionKind) {} }
export const languages: any = { _diagnostics: [] as any[], getDiagnostics: () => languages._diagnostics };
export const env: any = { clipboard: { _text: "", readText: async () => env.clipboard._text, writeText: async (t: string) => { env.clipboard._text = t; } } };
export interface Disposable { dispose(): any }
