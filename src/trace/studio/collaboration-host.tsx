import * as React from "react";
import { Users } from "lucide-react";
import type { TraceTransport } from "./transport";
import { Modal } from "./workbench";
import { PairFeed, useConversation, inviteHint, trouble } from "./collaboration";

export function ShareSession({
  client,
  id,
  opened,
  open,
  close,
  insert,
  disabled,
}: {
  client: TraceTransport;
  id: string;
  opened: boolean;
  open: () => void;
  close: () => void;
  insert: (value: string) => void;
  disabled: boolean;
}) {
  const [brief, edit] = React.useState("");
  const [code, type] = React.useState("");
  const [copied, copy] = React.useState(false);
  const [lastSeen, seen] = React.useState(0);
  const channel = useConversation((action, ticket) =>
    client.workspace!("collaborate", { id, change: { ...action, ticket } }, AbortSignal.timeout(7000)),
  );
  const { view, send, busy, issue } = channel;
  const version = view?.state === "active" ? view.messages.length : 0;
  React.useEffect(() => {
    if (opened) seen(version);
  }, [opened, version]);
  React.useEffect(() => {
    if (!view) {
      type("");
      copy(false);
      seen(0);
    }
  }, [!!view]);
  if (!opened) {
    if (!view) return null;
    const count = Math.max(0, version - lastSeen);
    return (
      <button type="button" className="pair-live" onClick={open}>
        <Users size={16} aria-hidden />
        {view.state === "active"
          ? "Collaborating with " + view.name
          : view.state === "pending"
            ? "Confirm " + view.name
            : "Invitation open"}
        <small>{issue ? "Check connection" : count ? count + " new" : "Open"}</small>
      </button>
    );
  }
  const stop = async () => {
    if (await send({ op: "stop" })) {
      edit("");
      close();
    }
  };
  return (
    <Modal title="Collaborate on this session" close={close}>
      <section className="pair-content">
        {!view ? (
          <form
            className="pair-compose"
            onSubmit={(e) => {
              e.preventDefault();
              void send({ op: "invite", brief });
            }}
          >
            <strong>Plan with one teammate</strong>
            <p>
              Share your brief, discussion and live progress for 15 minutes. Your teammate can suggest
              prompts. Only you can send one or approve a change.
            </p>
            <label>
              Shared brief
              <input
                autoComplete="off"
                required
                maxLength={600}
                value={brief}
                onChange={(e) => edit(e.target.value)}
                placeholder="What should you work on together?"
              />
            </label>
            <small>{inviteHint} Switching sessions ends access.</small>
            {trouble(issue)}
            <button className="wb-primary" disabled={busy || !brief.trim()}>
              Create collaboration link
            </button>
          </form>
        ) : (
          <>
            {view.state === "inviting" && (
              <>
                <strong>Invite your teammate</strong>
                <p>
                  Share this one-time link privately. It expires in two minutes. Your brief stays hidden until
                  you verify the browser.
                </p>
                <label>
                  Collaboration link
                  <input readOnly value={view.url} onFocus={(e) => e.target.select()} />
                </label>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(view.url);
                      copy(true);
                    } catch {
                      document.querySelector<HTMLInputElement>(".pair-content input[readonly]")?.select();
                    }
                  }}
                >
                  {copied ? "Link copied" : "Copy private link"}
                </button>
              </>
            )}
            {view.state === "pending" && (
              <form
                className="pair-compose"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (await send({ op: "approve", code })) type("");
                }}
              >
                <strong>Confirm {view.name}</strong>
                <p>
                  Ask for the six digits on their screen over a trusted channel. Once admitted, they will see
                  this brief and live counts.
                </p>
                <blockquote>{brief}</blockquote>
                <label>
                  Teammate code
                  <input
                    inputMode="numeric"
                    pattern="[0-9]{6}"
                    required
                    autoComplete="off"
                    maxLength={6}
                    value={code}
                    onChange={(e) => type(e.target.value.replace(/\D/g, ""))}
                  />
                </label>
                <button className="wb-primary" disabled={busy || code.length !== 6}>
                  Share for 15 minutes
                </button>
              </form>
            )}
            {view.state === "active" ? (
              <PairFeed
                channel={channel}
                view={view}
                host
                disabled={disabled}
                insert={(value) => {
                  insert(value);
                  close();
                }}
              />
            ) : (
              trouble(issue)
            )}
            <div className="pair-row">
              <button className="btn" disabled={busy} onClick={close}>
                Keep open in background
              </button>
              <button className="btn" data-variant="danger" disabled={busy} onClick={() => void stop()}>
                {view.state === "active" ? "End collaboration" : "Cancel invitation"}
              </button>
            </div>
          </>
        )}
      </section>
    </Modal>
  );
}
