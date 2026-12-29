import * as React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "./styles.css";
import "./reviewer.css";
import { DiscussionView, EndControls, useRoom } from "./live";
import { GuestSession } from "./collaboration";
import type { LiveState } from "../live-review";
const params = new URLSearchParams(location.hash.slice(1));
const invite = params.get("invite");
const sessionLink = params.get("pair");
const group = params.get("group") === "1";
history.replaceState(null, "", location.pathname);
// A second invitation opened in this tab is a fragment navigation. Start
// with a fresh in-memory session even if the previous room just closed.
window.addEventListener("hashchange", () => {
  if (/^#(?:pair|invite)=/.test(location.hash)) location.reload();
});
type Connected = Extract<LiveState, { state: "pending" }> & { key: string };
async function post(route: string, body: unknown = {}, key?: string) {
  const response = await fetch("/" + route, {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    keepalive: route === "leave" || route === "pair/leave",
    signal: AbortSignal.timeout(7000),
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
    body: JSON.stringify(body),
  });
  if (!response.ok && route.startsWith("pair/")) throw Error(response.status===409 ? "Check for new messages. Use a single line without sensitive text." : "Could not join this session. Check the invitation or name.");
  if (!response.ok)
    throw Error(
      "Could not send. Check for new replies, sensitive text or a closed thread. Each review allows 60 messages.",
    );
  return response.json();
}
function Guest({ initial }: { initial: Connected }) {
  const room = useRoom(
    initial,
    (route, body) => post(route, body, initial.key),
    () => post("leave", {}, initial.key),
  );
  const data = room.data;
  if (!data)
    return (
      <section className="reader-start peer-stack">
        <h1>Review closed</h1>
        <p>The connection ended. Ask the author for a new invitation to review more code.</p>
      </section>
    );
  return (
    <div className={data.state === "active" ? "peer-stack" : "reader-start peer-stack"}>
      {data.state === "pending" && (
        <>
          <p className="live-badge">Waiting for the author</p>
          <h1>Confirm your connection</h1>
          <p>
            Read this code to the author over a trusted channel. The code confirms this browser for this
            review only.
          </p>
          <strong className="live-code mono">
            {data.code.slice(0, 3)} {data.code.slice(3)}
          </strong>
          <p>Keep this tab open. You’ll see the selected lines after confirmation.</p>
        </>
      )}
      {data.state === "active" && <DiscussionView room={room} data={data} host={false} />}
      <EndControls host={false} data={data} leave={room.end} />
    </div>
  );
}
function Viewer() {
  const [name, input] = React.useState("");
  const [session, join] = React.useState<Connected>();
  const [error, fail] = React.useState(false);
  const [busy, wait] = React.useState(false);
  return (
    <main className="peer-reader peer-stack live-reader">
      <header className="peer-row between">
        <b>
          Trace <span>/</span> Live review
        </b>
        <small>Selected lines only</small>
      </header>
      {session ? (
        <Guest initial={session} />
      ) : !invite ? (
        <p>Open an invitation from the author to join a review.</p>
      ) : (
        <form
          className="reader-start peer-stack"
          onSubmit={async (e) => {
            e.preventDefault();
            wait(true);
            try {
              join(await post("join", { invite, name, group }));
            } catch {
              fail(true);
            } finally {
              wait(false);
            }
          }}
        >
          <h1>{group ? "Join a group review" : "Join a code review"}</h1>
          <p>
            {group
              ? "The author and up to three other reviewers, including later arrivals, can see your name and all comments."
              : "The author will see your name beside your comments."}{" "}
            The author must confirm your browser before you see code.
          </p>
          <label>
            Display name
            <input
              autoComplete="off"
              required
              maxLength={48}
              value={name}
              onChange={(e) => input(e.target.value)}
              placeholder="Your name"
            />
          </label>
          <button className="btn peer-primary" disabled={!name.trim() || busy}>
            {group ? "Request group access" : "Request access"}
          </button>
          {error && (
            <p role="alert">
              Couldn’t join. Try a different name or ask for a new invitation. “Author” is reserved.
            </p>
          )}
        </form>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(sessionLink ? <GuestSession invite={sessionLink} request={post}/> : <Viewer />);
