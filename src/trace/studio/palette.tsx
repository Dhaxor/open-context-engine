/**
 * Command palette.
 *
 * Built on cmdk rather than hand-rolled: filtering, roving focus, the
 * arrow/Enter/Escape contract, and the ARIA combobox wiring are a day's work to
 * get right and a permanent liability to get wrong. The dialog itself is a
 * native <dialog>, so focus trapping, inertness of the page behind it, and
 * Escape-to-close come from the platform.
 *
 * Deliberately not animated on open beyond a 180ms scale: this is invoked
 * dozens of times a day, and anything slower reads as lag.
 */

import * as React from "react";
import { Command } from "cmdk";
import type { FindResult } from "./desk";
import type { TraceTransport } from "./transport";
import { basename } from "../format";

export interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
}

export function CommandPalette({
  open,
  actions,
  onClose,
  client,
  jump,
}: {
  client?: TraceTransport;
  jump: (project: number, file?: string, line?: number, title?: string) => void;
  open: boolean;
  actions: PaletteAction[];
  onClose: () => void;
}) {
  const dialogRef = React.useRef<HTMLDialogElement>(null);

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const [query, search] = React.useState("");
  const [matches, set] = React.useState<FindResult[]>([]);
  const [status, message] = React.useState("");
  React.useEffect(() => {
    set([]);
    message("");
    if (!open) {
      search("");
      return;
    }
    const q = query.trim();
    if (!client?.workspace || q.length < 2) return;
    let live = true;
    message("Searching projects…");
    const timer = setTimeout(
      () =>
        client.workspace!("lookup", { query: q })
          .then((data: FindResult[]) => {
            if (live) {
              set(data);
              message("");
            }
          })
          .catch(() => {
            if (live) message("Project search unavailable.");
          }),
      180,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, client, open]);

  if (!open) return null;
  const found: PaletteAction[] = [];
  for (const group of matches) {
    const project = group.index;
    const hint = project + 1 + " · " + basename(group.workspace);
    for (const h of group.hits.slice(0, 12)) {
      found.push({
        id: "hit:" + project + ":" + h.path + ":" + h.line,
        label: h.path + (h.kind === "file" ? "" : ":" + h.line + " · " + h.label),
        hint,
        keywords: query,
        run: () => jump(project, h.path, h.line),
      });
    }
    for (const note of group.notes)
      found.push({
        id: "note:" + project + ":" + note.id,
        label: "Decision · " + note.text.slice(0, 120),
        hint,
        keywords: query,
        run: () => jump(project, note.path, 1),
      });
    for (const session of group.sessions)
      found.push({
        id: "history:" + project + ":" + session.id,
        label: "History · " + session.title,
        hint,
        keywords: query,
        run: () => jump(project, undefined, undefined, session.title),
      });
  }

  return (
    <dialog
      ref={dialogRef}
      className="palette-backdrop"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      aria-label="Command palette"
    >
      <div className="palette" onClick={(e) => e.stopPropagation()}>
        <Command loop>
          <Command.Input
            autoFocus
            value={query}
            maxLength={160}
            onValueChange={search}
            placeholder={client ? "Search commands, projects, symbols and files…" : "Type a command…"}
          />
          <Command.List>
            {status ? <div role="status">{status}</div> : <Command.Empty>No matches.</Command.Empty>}
            {[...actions, ...found].map((action) => (
              <Command.Item
                key={action.id}
                value={action.id}
                keywords={[action.label, action.keywords ?? ""]}
                onSelect={() => {
                  onClose();
                  action.run();
                }}
              >
                <span>{action.label}</span>
                {action.hint && <kbd>{action.hint}</kbd>}
              </Command.Item>
            ))}
          </Command.List>
        </Command>
      </div>
    </dialog>
  );
}
