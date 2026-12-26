import * as React from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { TraceTransport } from "./transport";
import { Modal } from "./workbench";

export function TerminalDialog({ client, close }: { client: TraceTransport; close: () => void }) {
  const holder = React.useRef<HTMLDivElement>(null);
  const [error, fail] = React.useState("");
  const [generation, ready] = React.useState(0);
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
    function send(control: string, input?: string) {
      if (!gen || !alive) return;
      const fields = { control, generation: gen, cols: term.cols, rows: term.rows, input };
      sequence = sequence
        .then(async () => {
          if (alive) await client.workspace!("terminal", fields);
        })
        .catch(report);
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
    <Modal title="Terminal" wide close={close}>
      <div className="desk-terminal" ref={holder} />
      <footer>
        {error || "Local interactive shell · closing detaches this session"}
        <button
          className="btn"
          disabled={!generation}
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
