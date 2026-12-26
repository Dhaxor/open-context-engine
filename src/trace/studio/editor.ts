import { editor, KeyCode, KeyMod } from "monaco-editor/esm/vs/editor/editor.api.js";
import "monaco-editor/esm/vs/editor/contrib/find/browser/findController.js";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js";
import "monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js";
import "monaco-editor/esm/vs/basic-languages/python/python.contribution.js";
import "monaco-editor/esm/vs/basic-languages/css/css.contribution.js";
import "monaco-editor/esm/vs/basic-languages/html/html.contribution.js";
import "monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js";
import type { DocumentView } from "../intelligence";

Object.assign(self, { MonacoEnvironment: { getWorker: () => new Worker("/editor.worker.js") } });

export function open(el: HTMLElement, file: DocumentView, line: number, save: () => void) {
  const languages: Record<string,string> = { ts: "typescript", tsx: "typescript", js: "javascript",
    jsx: "javascript", mjs: "javascript", md: "markdown", py: "python", css: "css", html: "html" };
  const source = editor.create(el, {
    value: file.text, language: languages[file.path.split(".").pop()!] || "plaintext",
    automaticLayout: true, theme: "vs-dark", minimap: { enabled: false }, fontSize: 13,
    fontFamily: "IBM Plex Mono, monospace", readOnly: !file.editable, scrollBeyondLastLine: false,
    accessibilitySupport: "auto", ariaLabel: file.path, fixedOverflowWidgets: true,
  });
  source.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, save);
  source.setPosition({ lineNumber: line || 1, column: 1 });
  source.revealLineInCenter(line || 1);
  source.focus();
  return { text: () => source.getModel()!.getValue(undefined, true), dispose: () => source.dispose() };
}
