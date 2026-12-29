// Per-user desktop login entries. The OS starts the installed Node entry
// point with two digests. No workspace command, key or URL goes here.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";

export function loginEntryPath(id: string, platform = process.platform, home = homedir(), env = process.env) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw Error("Invalid Trace project identifier.");
  const label = "com.opencontextengine.trace." + id;
  switch (platform) {
    case "darwin":
      return join(home, "Library", "LaunchAgents", label + ".plist");
    case "linux":
      return join(
        env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config"),
        "autostart",
        label + ".desktop",
      );
    case "win32":
      if (!env.APPDATA || !isAbsolute(env.APPDATA))
        throw Error("Cannot locate the current user's Startup folder.");
      return join(
        env.APPDATA,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Startup",
        "Trace " + id + ".lnk",
      );
    default:
      throw Error("Trace sign-in launch requires Windows, macOS or a Linux desktop.");
  }
}

function quoted(value: string) {
  // Desktop Entry Exec has both string escapes and command quoting.
  if (value.includes("%")) throw Error("Install Node and Trace in paths without percent signs.");
  // Each command escape needs two backslashes in the desktop file.
  // A literal backslash needs two such escapes.
  const escape = "\\\\";
  return '"' + value.replace(/["$\x60\\]/g, (ch) => escape + (ch === "\\" ? escape : ch)) + '"';
}
function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function shortcut(node: string, script: string, id: string, digest: string) {
  // Use the Windows shortcut API to serialize the file in a temporary
  // directory. Pass paths as data, never as PowerShell source.
  if (process.platform !== "win32" || !process.env.SystemRoot) throw Error("Windows shell unavailable.");
  if (/["%]/.test(node + script))
    throw Error("Install Node and Trace in paths without quotes or percent signs.");
  const staging = mkdtempSync(join(tmpdir(), "trace-entry-"));
  const file = join(staging, "Trace.lnk");
  try {
    execFileSync(
      join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$ErrorActionPreference='Stop'",
          "$shell=New-Object -ComObject WScript.Shell",
          "$item=$shell.CreateShortcut($env:TRACE_SHORTCUT)",
          "$item.TargetPath=$env:TRACE_NODE",
          "$item.Arguments=$env:TRACE_ARGS",
          "$item.Description='Trace workspace at sign-in'",
          "$item.Save()",
          "$saved=$shell.CreateShortcut($env:TRACE_SHORTCUT)",
          "if($saved.Arguments -ne $env:TRACE_ARGS -or $saved.TargetPath -ne $env:TRACE_NODE){throw 'Invalid shortcut'}",
        ].join(";"),
      ],
      {
        windowsHide: true,
        stdio: "ignore",
        // Cold PowerShell and COM initialization can take more than 20 seconds
        // on busy Windows hosts. Keep a bound on the entire verified write.
        timeout: 90_000,
        env: {
          ...process.env,
          TRACE_NODE: node,
          TRACE_SHORTCUT: file,
          TRACE_ARGS: '"' + script + '" ' + id + " " + digest,
        },
      },
    );
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT")
      throw new Error("Windows timed out creating the Trace shortcut. Sign-in launch was not enabled.", { cause: error });
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function loginEntry(
  id: string,
  digest: string,
  node: string,
  script: string,
  platform = process.platform,
): Buffer {
  if (
    ![id, digest].every((x) => /^[0-9a-f]{64}$/.test(x)) ||
    !node ||
    !script ||
    /[\x00-\x1f]/.test(node + script)
  )
    throw Error("Invalid Trace sign-in arguments.");
  const args = [node, script, id, digest];
  if (platform === "win32") return shortcut(node, script, id, digest);
  if (platform === "darwin")
    return Buffer.from(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        "<key>Label</key><string>com.opencontextengine.trace." + id + "</string>",
        "<key>ProgramArguments</key><array>",
        ...args.map((s) => "<string>" + xml(s) + "</string>"),
        "</array><key>RunAtLoad</key><true/>",
        "</dict></plist>",
        "",
      ].join("\n"),
    );
  if (platform !== "linux") throw Error("Unsupported desktop platform.");
  return Buffer.from(
    [
      "[Desktop Entry]",
      "Type=Application",
      "Name=Trace · " + id.slice(0, 8),
      "Comment=Start this Trace workspace at sign-in",
      "Terminal=false",
      "Exec=" + args.map(quoted).join(" "),
      "",
    ].join("\n"),
  );
}
