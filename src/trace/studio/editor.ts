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

export function open(
  el: HTMLElement,
  file: DocumentView,
  line: number,
  save: () => void,
  column = 1,
  options?: { change?: (text: string) => void; focus?: boolean; wrap?: boolean },
) {
  const languages: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    md: "markdown",
    py: "python",
    css: "css",
    html: "html",
  };
  const light = document.documentElement.dataset.scheme === "light";
  const palette = getComputedStyle(document.documentElement);
  const accent = palette.getPropertyValue("--prompt").trim(),
    background = palette.getPropertyValue("--void").trim();
  const brand = [accent, background].every((token) => /^#[0-9a-f]{6}$/i.test(token));
  if (brand)
    editor.defineTheme("trace-editor", {
      base: light ? "vs" : "vs-dark",
      inherit: true,
      rules: [],
      colors: {
        "editor.background": background,
        "editorCursor.foreground": accent,
        "editorLineNumber.activeForeground": accent,
        "editor.selectionBackground": accent + "38",
        "editor.lineHighlightBackground": accent + "0a",
      },
    });
  const source = editor.create(el, {
    value: file.text,
    language: languages[file.path.split(".").pop()!] || "plaintext",
    // Monaco's delayed word highlighter rejects an unhandled promise if a
    // file is closed immediately after focus. Explicit Find stays enabled.
    occurrencesHighlight: "off",
    automaticLayout: true,
    theme: brand ? "trace-editor" : light ? "vs" : "vs-dark",
    wordWrap: options?.wrap ? "on" : "off",
    lineNumbersMinChars: 3,
    folding: !options?.wrap,
    minimap: { enabled: false },
    fontSize: 13,
    fontFamily: "IBM Plex Mono, monospace",
    readOnly: !file.editable,
    scrollBeyondLastLine: false,
    accessibilitySupport: "auto",
    ariaLabel: file.path,
    fixedOverflowWidgets: true,
  });
  source.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, save);
  const position = { lineNumber: line || 1, column };
  source.setPosition(position);
  source.revealPositionInCenter(position);
  if (options?.focus !== false) source.focus();
  const text = () => source.getModel()!.getValue(undefined, true);
  const listener = options?.change && source.onDidChangeModelContent(() => options.change!(text()));
  return {
    text,
    layout: () => source.layout(),
    readonly: (on: boolean) => source.updateOptions({ readOnly: on }),
    dispose: () => {
      listener?.dispose();
      source.dispose();
    },
  };
}
