// Shared by the static guide builder and the optional browser controls.
// Use only fixed commands and JSON serialization. No shell interpolation, file access or network calls.
export const clients = {
  copilot: { label: "VS Code with Copilot", file: ".mcp.json", pinned: true, manual: true },
  vscode: { label: "VS Code (editor format)", file: ".vscode/mcp.json" },
  "claude-desktop": { label: "Claude Desktop", file: "claude_desktop_config.json", pinned: true },
  "claude-code": { label: "Claude Code", file: ".mcp.json" },
  cursor: { label: "Cursor", file: ".cursor/mcp.json" },
  windsurf: { label: "Legacy Windsurf Cascade", file: "~/.codeium/windsurf/mcp_config.json", pinned: true },
};

export const samplePath = "/Users/alex/Projects/book-orders";

function usablePath(path) {
  // Pinned servers should point at one local project, never a filesystem root.
  if (typeof path !== "string" || path !== path.trim() || path.length > 512) return false;
  if (/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]|\$\{|["<>]/u.test(path)) return false;
  const drive = /^[a-z]:[\\/]/i.test(path);
  if (!drive && !/^\/[^/]/.test(path)) return false;
  const parts = drive ? path.slice(3).split(/[\\/]/) : path.slice(1).split("/");
  if (drive && parts.some(part => /[?*:|]/.test(part))) return false;
  return parts.some(part => part.trim()) && !parts.some(part => part === "." || part === "..");
}

export function serverConfig(id, folder = samplePath) {
  if (!Object.hasOwn(clients, id)) throw new Error("Choose a supported client.");
  const pinned = clients[id].pinned;
  if (pinned && !usablePath(folder)) {
    throw new Error("Enter the full path to a project, for example C:\\Projects\\book-orders or /home/alex/book-orders.");
  }
  const args = ["mcp"];
  if (id !== "claude-code") args.push("--workspace", pinned ? folder : "${workspaceFolder}");
  const vscode = id === "vscode";
  const entry = { ...(vscode || id === "copilot" ? { type: "stdio" } : {}), command: "oce", args };
  if (id === "copilot") {
    entry.tools = ["index-status", "codebase-retrieval", "read-file", "find-symbol-definition", "find-symbol-references"];
  }
  return { [vscode ? "servers" : "mcpServers"]: { "open-context": entry } };
}

export function setupStep(id) {
  return clients[id].manual
    ? ["Check that the CLI is available before adding this entry manually", "oce --version"]
    : ["Preview the installer’s changes from your project folder", "oce mcp install " + id + " --print"];
}

export const examples = [
  [0, 0], [1, 1], [6, 1], [7, 2], [12, 2], [13, 3],
];
export const proposals = {
  original: {
    label: "Always add a box",
    expression: "Math.floor(count / 6) + 1",
    boxes: count => Math.floor(count / 6) + 1,
    review: "An empty order gets a box. Six and twelve books each get one box too many.",
  },
  floor: {
    label: "Drop the extra box",
    expression: "Math.floor(count / 6)",
    boxes: count => Math.floor(count / 6),
    review: "Six books now fit. But one, seven and thirteen books each need another box for the remainder.",
  },
  ceil: {
    label: "Round up",
    expression: "Math.ceil(count / 6)",
    boxes: count => Math.ceil(count / 6),
    review: "The partial box counts only when needed. Review the postage calculation before approving the change.",
  },
};

export function evaluatePacking(id) {
  if (!Object.hasOwn(proposals, id)) throw new Error("Choose a calculation.");
  return examples.map(([count, expected]) => {
    const actual = proposals[id].boxes(count);
    return { count, actual, expected, pass: actual === expected };
  });
}

function wireConfig(root) {
  const client = root.querySelector("[data-client]");
  const folder = root.querySelector("[data-folder]");
  const code = root.querySelector("[data-json]");
  const status = root.querySelector("[data-status]");
  const copy = root.querySelector("[data-copy-json]");
  const file = root.querySelector("[data-file]");
  const preview = root.querySelector("[data-preview]");
  const picker = root.querySelector("[data-folder-picker]");
  function update() {
    const id = client?.value ?? root.dataset.config;
    const spec = clients[id];
    picker.hidden = !spec.pinned;
    file.textContent = spec.file;
    const [instruction, command] = setupStep(id);
    root.querySelector("[data-instruction]").textContent = instruction;
    preview.textContent = command;
    status.textContent = "";
    folder.removeAttribute("aria-invalid");
    try {
      code.textContent = JSON.stringify(serverConfig(id, folder.value), null, 2);
      copy.disabled = false;
    } catch (error) {
      folder.setAttribute("aria-invalid", "true");
      code.textContent = "";
      copy.disabled = true;
      status.textContent = error.message;
    }
  }
  client?.addEventListener("change", update);
  folder.addEventListener("input", update);
  root.querySelector("[data-reset-path]").addEventListener("click", () => {
    folder.value = samplePath;
    update();
    folder.focus();
    folder.select();
  });
  copy.addEventListener("click", async () => {
    const text = code.textContent;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      if (code.textContent === text) status.textContent = "JSON copied.";
    } catch {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(code);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      status.textContent = "Use your device’s Copy action on the JSON below.";
    }
  });
  update();
  root.querySelectorAll("[data-enhance]").forEach(el => { el.hidden = false; });
}

function wirePacking(root) {
  const rows = root.querySelectorAll("tbody tr");
  function show(id) {
    const checks = evaluatePacking(id);
    const proposal = proposals[id];
    const passes = checks.filter(check => check.pass).length;
    root.querySelector("[data-formula]").textContent = "return " + proposal.expression + ";";
    for (const [i, result] of checks.entries()) {
      rows[i].querySelector("[data-actual]").textContent = result.actual;
      const cell = rows[i].querySelector("[data-result]");
      cell.textContent = result.pass ? "Pass" : "Fail";
      cell.dataset.result = result.pass ? "pass" : "fail";
    }
    root.querySelector("[data-total]").textContent = passes + " of " + checks.length + " passed";
    root.querySelector("[data-review]").textContent = proposal.review;
  }
  const choices = root.querySelector("fieldset");
  choices.addEventListener("change", event => show(event.target.value));
  show(choices.querySelector("input:checked").value);
  choices.hidden = false;
}

if (typeof document !== "undefined") {
  document.querySelectorAll("[data-config]").forEach(wireConfig);
  document.querySelectorAll("[data-packing]").forEach(wirePacking);
}
