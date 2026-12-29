import * as React from "react";
import { BookOpen, ListFilter, RefreshCw, Trash2 } from "lucide-react";
import { Icon } from "./workbench";
import type { TraceTransport } from "./transport";
import { availableStages, skillSize, skillStages, type Skill, type Profile } from "../profile";
import type { LibraryItem, InstalledSkill, SkillChange, SkillMarket } from "../skill-market";

function Contents({ item }: { item: LibraryItem }) {
  const { skill } = item;
  return (
    <>
      <div className="market-origin">
        <span>{item.source === "bundled" ? "Bundled with Trace" : "Local catalog · unverified"}</span>
        <small>
          v{item.version} · {skillSize(skill).toLocaleString()} characters
        </small>
      </div>
      <h2>{skill.name}</h2>
      <p>{item.description}</p>
      <strong>Where it runs</strong>
      <p>
        {skill.stages?.map((s) => skillStages[s]).join(" · ") ?? "Every task stage except independent review"}
      </p>
      <strong>Instructions</strong>
      <pre>{skill.text}</pre>
      {skill.references?.map((ref) => (
        <React.Fragment key={ref.name}>
          <strong>{ref.name}</strong>
          <pre>{ref.text}</pre>
        </React.Fragment>
      ))}
      <details>
        <summary>Package SHA-256</summary>
        <code>{item.digest}</code>
      </details>
    </>
  );
}

export function SkillBrowser({ client }: { client: TraceTransport }) {
  const [data, load] = React.useState<SkillMarket>();
  const [busy, wait] = React.useState(true);
  const [issue, fail] = React.useState("");
  const [notice, say] = React.useState("");
  const [id, pick] = React.useState("");
  const [filter, search] = React.useState("");
  const [reviewed, allow] = React.useState(false);
  const [removing, remove] = React.useState(false);
  const right = React.useRef<HTMLElement>(null);
  const pending = React.useRef<AbortController | null>(null);
  function clear() {
    allow(false);
    remove(false);
    fail("");
    say("");
    right.current?.scrollTo(0, 0);
  }
  function select(value: string) {
    pick(value);
    clear();
  }
  const fetchCatalog = React.useCallback(
    async (change?: SkillChange) => {
      pending.current?.abort();
      const ac = new AbortController();
      pending.current = ac;
      wait(true);
      clear();
      try {
        const listing: SkillMarket = await client.workspace!("skills", { change }, ac.signal);
        if (ac.signal.aborted) return;
        load(listing);
        if (change)
          say(
            change.op === "remove"
              ? "Removed. Existing profile copies are unchanged."
              : change.op === "disable"
                ? "Disabled for new copies."
                : "Available in New task → Profiles and skills.",
          );
      } catch (err) {
        if (!ac.signal.aborted) fail(err instanceof Error ? err.message : "Unable to load skills.");
      } finally {
        if (!ac.signal.aborted) wait(false);
      }
    },
    [client],
  );
  React.useEffect(() => {
    void fetchCatalog();
    return () => pending.current?.abort();
  }, [fetchCatalog]);
  const installed = data?.installed ?? [];
  const candidates = new Map((data?.catalog ?? []).map((p) => [p.id, p]));
  for (const pinned of installed) {
    const candidate = candidates.get(pinned.id);
    if (!candidate || candidate.source !== pinned.source || candidate.version <= pinned.version)
      candidates.set(pinned.id, pinned);
  }
  const choices = [...candidates.values()].filter((item) =>
    [item.id, item.skill.name, item.description, item.source, ...(item.skill.stages ?? [])]
      .join(" ")
      .toLowerCase()
      .includes(filter.trim().toLowerCase()),
  );
  const active = choices.find((p) => p.id === id) ?? choices[0];
  const saved = installed.find((p) => p.id === active?.id);
  const newer = !!(saved && active && saved.version < active.version);
  const item = removing ? saved : active;
  const state = (candidate: LibraryItem) => {
    const current = installed.find((p) => p.id === candidate.id);
    if (!current) return candidate.source === "bundled" ? "Bundled" : "Local";
    return current.version < candidate.version ? "Update" : current.enabled ? "Enabled" : "Disabled";
  };
  const approval = !!item && !removing && (!saved || newer || !saved.enabled);
  const update = (op: SkillChange["op"]) => {
    const pkg = op === "install" || op === "update" ? active : saved;
    if (!pkg || !data || busy) return;
    void fetchCatalog({ op, id: pkg.id, digest: pkg.digest, revision: data.revision, reviewed });
  };
  return (
    <>
      <div className="market skill-market" aria-busy={busy}>
        <nav aria-label="Text skills">
          <div>
            <label>
              <ListFilter size={16} />
              <input
                type="search"
                aria-label="Filter skills"
                placeholder="Name, stage or use"
                value={filter}
                onChange={(e) => {
                  search(e.target.value);
                  select("");
                }}
              />
            </label>
            <Icon label="Refresh skill catalog" disabled={busy} onClick={() => void fetchCatalog()}>
              <RefreshCw />
            </Icon>
          </div>
          <small>
            {installed.filter((p) => p.enabled).length} enabled · {installed.length} installed
          </small>
          <select
            aria-label="Choose skill"
            disabled={busy || !choices.length}
            value={active?.id ?? ""}
            onChange={(e) => select(e.target.value)}
          >
            {choices.map((p) => (
              <option value={p.id} key={p.id}>
                {p.skill.name} · {state(p)}
              </option>
            ))}
          </select>
          {choices.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={busy}
              className="wb-path"
              aria-pressed={active?.id === p.id}
              onClick={() => select(p.id)}
            >
              {p.skill.name}
              <small>{state(p)}</small>
            </button>
          ))}
        </nav>
        <section ref={right} aria-label="Skill preview">
          {data?.warning && <p role="alert">{data.warning}</p>}
          {item ? (
            <>
              <Contents item={item} />
              {newer && !removing && (
                <details>
                  <summary>Compare installed version · v{saved!.version}</summary>
                  <Contents item={saved!} />
                </details>
              )}
              {removing ? (
                <p>Remove this skill from the library? Saved profiles keep their copies.</p>
              ) : (
                <>
                  <p>
                    Profiles copy the text into the chosen stages. The selected agents receive that text when
                    a task runs. This package grants no tools or permissions.
                  </p>
                  {approval ? (
                    <label>
                      <input type="checkbox" checked={reviewed} onChange={(e) => allow(e.target.checked)} />I
                      reviewed the complete skill text.
                    </label>
                  ) : (
                    <p>
                      Choose <b>New task → Profiles and skills</b> to copy this version into a profile.
                      Updating or disabling it here leaves existing copies untouched.
                    </p>
                  )}
                </>
              )}
            </>
          ) : (
            <p>
              {busy
                ? "Reading the project library…"
                : issue
                  ? "Refresh the catalog to try again."
                  : "No matching skills."}
            </p>
          )}
        </section>
      </div>
      <footer>
        <span role={issue ? "alert" : "status"}>
          {issue || notice || (busy ? "Working…" : "Skills are added to profiles by hand.")}
        </span>
        {saved &&
          (!removing ? (
            <Icon
              label="Remove skill"
              disabled={busy}
              onClick={() => {
                clear();
                remove(true);
              }}
            >
              <Trash2 />
            </Icon>
          ) : (
            <button className="btn" disabled={busy} onClick={clear}>
              Cancel
            </button>
          ))}
        {saved && !removing && saved.enabled && newer && (
          <button className="btn" disabled={busy} onClick={() => update("disable")}>
            Disable
          </button>
        )}
        {item && (
          <button
            type="button"
            className={approval ? "wb-primary" : "btn"}
            disabled={busy || (approval && !reviewed)}
            onClick={() =>
              update(
                removing
                  ? "remove"
                  : !saved
                    ? "install"
                    : newer
                      ? "update"
                      : saved.enabled
                        ? "disable"
                        : "enable",
              )
            }
          >
            {removing
              ? "Confirm removal"
              : !saved
                ? "Install skill"
                : newer
                  ? "Update skill"
                  : saved.enabled
                    ? "Disable skill"
                    : "Enable skill"}
          </button>
        )}
      </footer>
    </>
  );
}

// Intersect the stages on selection. The immutable copy in the editor is the precise
// text the user sees and approves, independent of later catalog changes.
export function InstalledSkills({
  client,
  profile,
  insert,
}: {
  client: TraceTransport;
  profile: Profile;
  insert: (skill: Skill) => void;
}) {
  const [items, list] = React.useState<InstalledSkill[]>([]);
  const [error, fail] = React.useState("");
  React.useEffect(() => {
    const ac = new AbortController();
    client.workspace!("skills", {}, ac.signal)
      .then((state: SkillMarket) => {
        if (!ac.signal.aborted) list(state.installed.filter((p) => p.enabled));
      })
      .catch(() => {
        if (!ac.signal.aborted) fail("Project skills unavailable. Reopen the profile to try again.");
      });
    return () => ac.abort();
  }, [client]);
  if (error) return <small role="alert">{error}</small>;
  if (!items.length) return null;
  const allowed = availableStages(profile);
  const compatible = (item: InstalledSkill) =>
    !item.skill.stages || item.skill.stages.some((s) => allowed.includes(s));
  const pick = (id: string) => {
    const item = items.find((p) => p.id === id);
    if (!item || !compatible(item)) return;
    const stages = item.skill.stages?.filter((s) => allowed.includes(s));
    insert({ ...item.skill, stages });
  };
  return (
    <label>
      <span>
        <BookOpen size={16} /> Marketplace skills
      </span>
      <select aria-label="Add marketplace skill" value="" onChange={(e) => pick(e.target.value)}>
        <option value="" disabled>
          Copy skill for matching stages
        </option>
        {items.map((item) => (
          <option
            key={item.id}
            value={item.id}
            disabled={!compatible(item) || profile.skills.some((s) => s.name === item.skill.name)}
          >
            {item.skill.name} · v{item.version}
            {!compatible(item) ? " · different stages" : ""}
          </option>
        ))}
      </select>
      <small>
        Review the copied instructions and stages before saving. Future library changes don’t change this
        copy.
      </small>
    </label>
  );
}
