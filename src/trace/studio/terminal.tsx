import * as React from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { TraceTransport } from "./transport";
import { Modal } from "./workbench";

export function TerminalDialog({ client, close }: { client: TraceTransport; close: () => void }) {
  const holder = React.useRef<HTMLDivElement>(null);
  const [error, fail] = React.useState("");
  const [generation, ready] = React.useState(0);
  const [draining, setDraining] = React.useState(false);
  const detach = React.useRef(close);
  React.useEffect(() => {
    let alive = true,
      timer: number,
      sequence = Promise.resolve(),
      offset = 0,
      gen = 0;
    const element = holder.current!;
    const style = getComputedStyle(document.documentElement);
    const token = (name: string) => style.getPropertyValue("--" + name).trim();
    const term = new Terminal({
      fontFamily: token("type-mono"),
      fontSize: 14,
      theme: { background: token("void"), foreground: token("ink"), cursor: token("prompt") },
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    fit.fit();
    const report = (e: unknown) => {
      if (alive) fail(e instanceof Error ? e.message : "Terminal disconnected.");
    };
    // Keep ordered writes attached to this dialog's session. A project
    // switch unmounts it and must never forward a suffix to another shell.
    let closing = false;
    let writeFailed = false;
    detach.current = async () => {
      if (closing) return;
      if (!gen || writeFailed) return close();
      closing = true;
      term.options.disableStdin = true;
      setDraining(true);
      await sequence;
      if (!alive) return;
      if (!writeFailed) return close();
      closing = false;
      setDraining(false);
    };
    function send(control: string, input?: string) {
      if (!gen || !alive || closing || writeFailed) return;
      const fields = { control, generation: gen, cols: term.cols, rows: term.rows, input };
      sequence = sequence
        .then(async () => {
          if (!alive || writeFailed || gen !== fields.generation) return;
          await client.workspace!("terminal", fields, AbortSignal.timeout(10000));
        })
        .catch(() => {
          if (!alive) return;
          // Sending only the rest of a command after a failed write could
          // execute unintended text. Don't retry or send the queued Enter.
          writeFailed = true;
          term.options.disableStdin = true;
          fail("Delivery interrupted. Reopen the terminal and check the command before continuing.");
        });
    }
    async function poll(control = "read") {
      try {
        const data = await client.workspace!("terminal", {
          control,
          offset,
          generation: gen,
          cols: term.cols,
          rows: term.rows,
        });
        if (!alive) return;
        if (gen && gen !== data.generation) {
          fail("Terminal changed. Reopen to attach.");
          return;
        }
        offset = data.offset;
        gen = data.generation;
        if (data.data) term.write(data.data);
        if (!data.running) {
          gen = 0;
          ready(0);
          fail("Shell exited. Reopen to start again.");
          return;
        }
        ready(gen);
        timer = window.setTimeout(() => void poll(), 130);
      } catch (e) {
        report(e);
      }
    }
    const observer = new ResizeObserver(() => {
      fit.fit();
      send("resize");
    });
    observer.observe(element);
    term.onData((value) => send("input", value));
    term.focus();
    void poll("start");
    return () => {
      alive = false;
      clearTimeout(timer);
      observer.disconnect();
      term.dispose();
    };
  }, [client]);
  return (
    <Modal title="Terminal" wide close={() => detach.current()}>
      <div className="desk-terminal" ref={holder} />
      <footer>
        <span role="status">
          {error ||
            (draining
              ? "Sending terminal input…"
              : "Local interactive shell · closing detaches this session")}
        </span>
        <button
          className="btn"
          disabled={!generation || draining}
          onClick={async () => {
            try {
              await client.workspace!("terminal", { control: "stop", generation });
              close();
            } catch {
              fail("Shell unavailable.");
            }
          }}
        >
          End shell
        </button>
      </footer>
    </Modal>
  );
}
