import { findProgram } from "../core/program";

type Pty = import("@lydell/node-pty").IPty;

/** Only enabled by --terminal on a trusted host. No model tool is registered.
 * Keep a rolling buffer for a client that switches tabs or sessions. */
export class LocalTerminal {
  private process?: Pty;
  private buffer = "";
  private cursor = 0;
  private generation = 0;
  constructor(private cwd: string) {}
  handle(action: string, fields: Record<string, unknown>) {
    const size = (n: unknown, min: number, max: number) =>
      Math.min(max, Math.max(min, Math.floor(Number(n) || min)));
    const cols = size(fields.cols, 12, 300),
      rows = size(fields.rows, 3, 120);
    if (action === "start" && !this.process) {
      const shell = findProgram(process.platform === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/sh");
      if (!shell) throw Error("No interactive shell installed.");
      let driver: typeof import("@lydell/node-pty");
      try {
        driver = require("@lydell/node-pty");
      } catch {
        throw Error("Install the optional @lydell/node-pty runtime for your platform.");
      }
      this.buffer = "";
      this.cursor = 0;
      this.generation++;
      const child = (this.process = driver.spawn(shell, [], {
        name: "xterm-256color",
        cwd: this.cwd,
        cols,
        rows,
        env: process.env,
      }));
      child.onData((chunk) => {
        if (child !== this.process) return;
        this.cursor += chunk.length;
        this.buffer = (this.buffer + chunk).slice(-200000);
      });
      child.onExit(() => {
        if (this.process === child) this.process = undefined;
      });
    }
    if (action === "input" || action === "resize" || action === "stop") {
      if (!this.process || fields.generation !== this.generation) throw Error("Terminal exited or restarted.");
      if (action === "resize") this.process.resize(cols, rows);
      if (action === "stop") this.close();
      if (action === "input" && typeof fields.input === "string" && fields.input.length <= 65536)
        this.process.write(fields.input);
      return { ok: true };
    }
    const offset = fields.generation === this.generation ? Number(fields.offset) || 0 : 0;
    return {
      data: this.buffer.slice(Math.max(0, this.buffer.length - this.cursor + offset)),
      generation: this.generation,
      offset: this.cursor,
      running: !!this.process,
    };
  }
  close() {
    const child = this.process;
    this.process = undefined;
    this.buffer = "";
    child?.kill();
  }
}
