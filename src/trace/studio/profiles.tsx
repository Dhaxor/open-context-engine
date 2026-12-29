import * as React from "react";
import { BookOpen, Check, Download, FileUp, GitFork, Plus, Trash2, X } from "lucide-react";
import {
  bindProfile,
  checkBindings,
  parseProfile,
  skillSize,
  parseSkillReference,
  skillStages,
  availableStages,
  type Profile,
  type InstalledProfile,
  type Skill,
} from "../profile";
import { InstalledSkills } from "./skill-market";
import type { Engine } from "../hub";
import type { TraceTransport } from "./transport";
import { Modal, Icon } from "./workbench";
import "./profiles.css";

const message = (e: unknown) => (e instanceof Error ? e.message : "Could not read this profile.");
const ref = (p: InstalledProfile) => ({ id: p.id, version: p.version });
const count = (n: number) => n + " skill" + (n === 1 ? "" : "s");
const agentLabel = (engines: Engine[], id: string) => engines.find((e) => e.id === id)?.label ?? id;

export function Recipients({ body, engines }: { body: Profile; engines: Engine[] }) {
  const { agent, planning, reviewer } = body;
  const steps = [
    ["Task agent", agent],
    ["Tests", planning?.tests],
    ["Docs", planning?.docs],
    ["Review", reviewer],
  ];
  return (
    <section className="profile-flow" aria-label="Profile assignments">
      <strong>
        <GitFork />
        {planning ? "Reviewed plan" : "Direct task"} · {planning?.width ?? 1}{" "}
        {(planning?.width ?? 1) === 1 ? "worker" : "workers"}
      </strong>
      {steps.map(
        ([label, id]) =>
          id && (
            <div key={label}>
              <small>{label}</small>
              <code>
                {agentLabel(engines, id)}
                {id !== "trace" && " · " + id}
              </code>
            </div>
          ),
      )}
      <div>
        <small>Limits</small>
        <code>
          {body.budget.toLocaleString()} tokens · {body.limit} repair{body.limit === 1 ? "" : "s"}
          {body.maxUSD !== undefined ? " · $" + body.maxUSD : ""}
        </code>
      </div>
    </section>
  );
}

function Scope({ skill }: { skill: Skill }) {
  return (
    <span className="skill-scope">
      {skill.stages ? skill.stages.map((s) => skillStages[s]).join(" · ") : "All stages"}
    </span>
  );
}

export function SkillSummary({ skills }: { skills: Skill[] }) {
  if (!skills.length) return null;
  return (
    <section className="skill-summary" aria-label="Skill delivery">
      {skills.map((skill) => (
        <div key={skill.name}>
          <strong>{skill.name}</strong>
          <Scope skill={skill} />
          {skill.references?.map((r) => (
            <code key={r.name}>{r.name}</code>
          ))}
        </div>
      ))}
    </section>
  );
}

function StagePicker({
  skill,
  profile,
  update,
  index,
}: {
  skill: Skill;
  profile: Profile;
  update: (s: Skill) => void;
  index: number;
}) {
  const available = availableStages(profile);
  const active = skill.stages ?? [];
  const stages = [...new Set([...available, ...active])];
  if (stages.length === 1 && !active.length) return <small>Implementation only</small>;
  return (
    <fieldset className="skill-stages" aria-label={"Stages for skill " + (index + 1)}>
      <legend>Include in</legend>
      <div>
        <button
          type="button"
          aria-pressed={!skill.stages}
          onClick={() => update({ ...skill, stages: undefined })}
        >
          All stages
        </button>
        {stages.map((stage) => {
          const selected = active.includes(stage);
          return (
            <button
              key={stage}
              type="button"
              aria-pressed={selected}
              aria-disabled={selected && active.length === 1}
              onClick={() =>
                !(selected && active.length === 1) &&
                update({
                  ...skill,
                  stages: selected ? active.filter((s) => s !== stage) : [...active, stage],
                })
              }
            >
              {skillStages[stage]}
              {!available.includes(stage) ? " · unavailable" : ""}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

function References({
  skill,
  remove,
  expanded = false,
}: {
  skill: Skill;
  remove?: (i: number) => void;
  expanded?: boolean;
}) {
  return (
    <>
      {skill.references?.map((ref, i) => (
        <div key={ref.name} className="skill-reference">
          <details open={expanded}>
            <summary>
              <code>{ref.name}</code> <small>{ref.text.length.toLocaleString()} chars</small>
            </summary>
            <pre>{ref.text}</pre>
          </details>
          {remove && (
            <Icon label={"Remove " + ref.name} onClick={() => remove(i)}>
              <X />
            </Icon>
          )}
        </div>
      ))}
    </>
  );
}

function SkillEditor({
  skill,
  index,
  profile,
  update,
  remove,
  attach,
}: {
  skill: Skill;
  index: number;
  profile: Profile;
  update: (s: Skill) => void;
  remove: () => void;
  attach: (file: File) => void;
}) {
  const picker = React.useRef<HTMLInputElement>(null);
  const chars = skillSize(skill);
  return (
    <section className="skill-edit" aria-label={"Edit skill " + (index + 1)}>
      <label>
        Skill {index + 1}
        <input
          maxLength={64}
          value={skill.name}
          placeholder="Name"
          onChange={(e) => update({ ...skill, name: e.target.value })}
        />
      </label>
      <Icon label={"Remove skill " + (index + 1)} onClick={remove}>
        <X />
      </Icon>
      <StagePicker index={index} profile={profile} skill={skill} update={update} />
      <label>
        Instructions {index + 1}
        <textarea rows={3} value={skill.text} onChange={(e) => update({ ...skill, text: e.target.value })} />
      </label>
      <References
        skill={skill}
        remove={(i) => {
          const refs = skill.references!.filter((_, n) => n !== i);
          update({ ...skill, references: refs.length ? refs : undefined });
        }}
      />
      <div className="profile-tools">
        <button
          type="button"
          className="btn"
          disabled={skill.references?.length === 3}
          onClick={() => picker.current?.click()}
        >
          <FileUp />
          Add reference
        </button>
        <input
          hidden
          type="file"
          ref={picker}
          aria-label={"Reference for skill " + (index + 1)}
          accept=".md,.txt,.json"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) attach(file);
            e.target.value = "";
          }}
        />
        <small data-over={chars > 8000}>{chars.toLocaleString()} / 8,000 chars</small>
      </div>
    </section>
  );
}

function download(p: Profile) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(p, null, 2) + "\n"], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "trace-profile.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function ProfileLibrary({
  client,
  engines,
  workers,
  current,
  active,
  choose,
  close,
}: {
  client: TraceTransport;
  engines: Engine[];
  workers: number;
  current: () => Profile;
  active?: InstalledProfile;
  choose: (p?: InstalledProfile) => void;
  close: () => void;
}) {
  const [items, list] = React.useState<InstalledProfile[]>();
  const [saved, select] = React.useState<InstalledProfile>();
  const [draft, edit] = React.useState<Profile>();
  const [state, show] = React.useState<"view" | "edit" | "import" | "remove">("view");
  const [error, fail] = React.useState("");
  const [busy, wait] = React.useState(false);
  const [reload, retry] = React.useState(0);
  const input = React.useRef<HTMLInputElement>(null),
    markdown = React.useRef<HTMLInputElement>(null);
  const panel = React.useRef<HTMLDivElement>(null);
  const open = (p?: InstalledProfile) => {
    select(p);
    edit(p?.body);
    show("view");
    fail("");
    panel.current?.scrollTo(0, 0);
  };
  React.useEffect(() => {
    const ac = new AbortController();
    client.workspace!("profiles", {}, ac.signal)
      .then((rows: InstalledProfile[]) => {
        if (ac.signal.aborted) return;
        list(rows);
        open(rows.find((p) => p.id === active?.id) ?? rows[0]);
      })
      .catch((e) => {
        if (!ac.signal.aborted) fail(message(e));
      });
    return () => ac.abort();
  }, [client, reload]);
  const update = (p: Profile) => {
    fail("");
    edit(p);
  };
  const fromSetup = (replace = false) => {
    try {
      const p = current();
      edit({ ...p, name: replace ? draft!.name : "", skills: replace ? draft!.skills : [] });
      if (!replace) select(undefined);
      show("edit");
      fail("");
      panel.current?.scrollTo(0, 0);
    } catch (e) {
      fail(message(e));
    }
  };
  const mutate = async (remove = false) => {
    if (busy || !items || !draft) return;
    wait(true);
    fail("");
    try {
      const body = parseProfile(draft);
      const change = remove
        ? { op: "remove", ref: ref(saved!) }
        : { op: "save", body, bindings: bindProfile(body, engines, workers), ref: saved && ref(saved) };
      const result: InstalledProfile | null = await client.workspace!(
        "profiles",
        { change },
        new AbortController().signal,
      );
      const next = items.filter((i) => i.id !== saved?.id);
      if (result) next.unshift(result);
      if (saved && active?.id === saved.id) choose(undefined);
      list(next);
      open(next[0]);
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  };
  const read = async (file: File, isSkill = false, referenceFor?: number) => {
    if (file.size > 64000) {
      fail("Choose a text file under 64 KB.");
      return;
    }
    wait(true);
    try {
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (referenceFor !== undefined) {
        const skill = draft?.skills[referenceFor];
        if (!skill) return;
        const ref = parseSkillReference({ name: file.name, text: raw });
        const refs = skill.references ?? [];
        if (
          refs.some((r) => r.name.normalize("NFC").toLowerCase() === ref.name.normalize("NFC").toLowerCase())
        )
          throw Error("That filename is already attached to this skill.");
        const next = { ...skill, references: [...refs, ref] };
        if (skillSize(next) > 8000)
          throw Error("Keep this skill and its references within 8,000 characters.");
        modify(referenceFor, next);
      } else if (isSkill) {
        if (!draft) return;
        const name = raw.match(/^name:\s*([^\r\n]{1,64})$/m)?.[1] ?? file.name.replace(/\.md$/i, "");
        update({ ...draft, skills: [...draft.skills, { name, text: raw.replace(/\r\n/g, "\n") }] });
      } else {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw Error("Select a valid Trace profile JSON file.");
        }
        const body = parseProfile(parsed);
        select(undefined);
        update(body);
        show("import");
        panel.current?.scrollTo(0, 0);
      }
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  };
  const editing = state === "edit",
    removing = state === "remove",
    view = state === "view";
  const modify = (i: number, skill?: Skill) => {
    if (!draft) return;
    const skills = draft.skills.slice();
    skills.splice(i, 1, ...(skill ? [skill] : []));
    update({ ...draft, skills });
  };
  let issue = "";
  if (draft && !removing) {
    try {
      if (view && saved) checkBindings(saved, engines, workers);
      else bindProfile(draft, engines, workers);
    } catch (e) {
      issue = message(e);
    }
  }
  const dirty = !view;
  const act = (p: InstalledProfile) => {
    if (!busy && view && !issue) {
      choose(p);
      close();
    }
  };
  return (
    <Modal
      title="Profiles and skills"
      wide
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="profile-library" data-editing={dirty}>
        <nav aria-label="Project profiles">
          <small>Project profiles</small>
          {!!items?.length && (
            <select
              aria-label="Project profile"
              className="profile-picker"
              value={saved?.id ?? ""}
              disabled={busy || dirty}
              onChange={(e) => open(items.find((p) => p.id === e.target.value))}
            >
              {items.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.body.name} · {count(p.body.skills.length)}
                </option>
              ))}
            </select>
          )}
          {items?.map((item) => (
            <button
              type="button"
              className="wb-path"
              key={item.id}
              aria-pressed={item.id === saved?.id}
              disabled={busy || dirty}
              onClick={() => open(item)}
            >
              <BookOpen />
              <span>
                {item.body.name}
                <small>
                  {count(item.body.skills.length)} · {item.body.planning ? "Plan" : "Direct"}
                </small>
              </span>
            </button>
          ))}
          <button className="wb-path" disabled={!items || busy || dirty} onClick={() => fromSetup()}>
            <Plus />
            New profile
          </button>
          <button
            className="wb-path"
            disabled={!items || busy || dirty}
            onClick={() => input.current?.click()}
          >
            <FileUp />
            Import profile
          </button>
          <input
            hidden
            ref={input}
            type="file"
            accept=".json"
            aria-label="Profile file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void read(file);
              e.target.value = "";
            }}
          />
        </nav>
        <div className="wb-form profile-content" ref={panel} inert={busy}>
          {!items &&
            (!error ? (
              <p role="status">Loading profiles…</p>
            ) : (
              <button
                className="btn"
                onClick={() => {
                  fail("");
                  retry(reload + 1);
                }}
              >
                Try again
              </button>
            ))}
          {items && !draft && (
            <>
              <strong>Reuse a task setup</strong>
              <p>
                Choose agents and limits in Run a task, then save them here with instructions for the team.
                The goal and schedule stay with each task.
              </p>
              <button className="wb-primary" onClick={() => fromSetup()}>
                Save current setup
              </button>
            </>
          )}
          {draft && (
            <>
              {editing ? (
                <label>
                  Profile name
                  <input
                    autoFocus
                    maxLength={64}
                    placeholder="Release checks"
                    value={draft.name}
                    onChange={(e) => update({ ...draft, name: e.target.value })}
                  />
                </label>
              ) : (
                <div className="profile-heading">
                  <strong>{draft.name}</strong>
                  <small>
                    {saved ? "Project · " + saved.version.slice(0, 8) : "Imported · review before installing"}
                  </small>
                </div>
              )}
              {removing ? (
                <p>
                  Remove this profile and its skills from the project? Existing conversations and completed
                  task records will remain.
                </p>
              ) : (
                <>
                  <Recipients body={draft} engines={engines} />
                  {editing && saved && (
                    <button className="btn" onClick={() => fromSetup(true)}>
                      Replace agents and limits from task form
                    </button>
                  )}
                  {issue && <p role="alert">{issue}</p>}
                  <div className="profile-heading">
                    <b>Instructions · {count(draft.skills.length)}</b>
                    <small>
                      {draft.skills.reduce((sum, s) => sum + skillSize(s), 0).toLocaleString()} / 12,000 chars
                    </small>
                  </div>
                  <small>
                    {editing &&
                      "Choose which steps receive each skill. Attach up to three .md, .txt or .json files per skill. "}
                    References are copied as text. Earlier turns may remain in shared history. Keep secrets
                    out.
                  </small>
                  {draft.skills.map((skill, i) =>
                    editing ? (
                      <SkillEditor
                        key={i}
                        index={i}
                        skill={skill}
                        profile={draft}
                        update={(value) => modify(i, value)}
                        remove={() => modify(i)}
                        attach={(file) => void read(file, false, i)}
                      />
                    ) : (
                      <section className="skill-read" key={skill.name}>
                        <header>
                          <strong>{skill.name}</strong>
                          <Scope skill={skill} />
                        </header>
                        <pre>{skill.text}</pre>
                        <References skill={skill} expanded={state === "import"} />
                      </section>
                    ),
                  )}
                  {editing && draft.skills.length < 6 && (
                    <>
                      <div className="profile-tools">
                        <button
                          className="btn"
                          onClick={() => modify(draft.skills.length, { name: "", text: "" })}
                        >
                          <Plus />
                          Add skill
                        </button>
                        <button className="btn" disabled={busy} onClick={() => markdown.current?.click()}>
                          <FileUp />
                          Load Markdown
                        </button>
                        <input
                          ref={markdown}
                          aria-label="Markdown file"
                          type="file"
                          hidden
                          accept=".md"
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) void read(file, true);
                            e.target.value = "";
                          }}
                        />
                      </div>
                      {!client.editor && <InstalledSkills client={client} profile={draft} insert={skill=>modify(draft.skills.length,skill)}/>}
                      {items?.some((x) => x.body.skills.length > 0) && (
                        <label>
                          Copy an installed skill
                          <select
                            value=""
                            onChange={(e) => {
                              const [a, b] = e.target.value.split("/").map(Number);
                              if (items[a]?.body.skills[b])
                                modify(draft.skills.length, items[a].body.skills[b]);
                            }}
                          >
                            <option disabled value="">
                              Choose a skill
                            </option>
                            {items.map((x, a) =>
                              x.body.skills.map((s, b) => (
                                <option key={x.id + b} value={a + "/" + b}>
                                  {x.body.name} · {s.name}
                                </option>
                              )),
                            )}
                          </select>
                        </label>
                      )}
                    </>
                  )}
                  {view && saved && (
                    <div className="profile-tools">
                      <button
                        className="btn"
                        onClick={() => {
                          show("edit");
                          fail("");
                          panel.current?.scrollTo(0, 0);
                        }}
                      >
                        Edit profile
                      </button>
                      <button className="btn" onClick={() => download(saved.body)}>
                        <Download />
                        Export JSON
                      </button>
                      <button className="btn" onClick={() => show("remove")}>
                        <Trash2 />
                        Remove
                      </button>
                    </div>
                  )}
                  {state === "import" && (
                    <small>
                      Check all instructions and the local models shown here. Installation saves this setup to
                      this project only.
                    </small>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
      <footer className="task-submit">
        {error ? (
          <span role="alert">{error}</span>
        ) : (
          <span>
            {removing
              ? "Remove from project"
              : view
                ? "Apply to this task only"
                : editing
                  ? "Project only"
                  : "No task will start"}
          </span>
        )}
        {dirty && (
          <button className="btn" disabled={busy} onClick={() => open(saved ?? items?.[0])}>
            Cancel
          </button>
        )}
        {removing ? (
          <button className="btn" disabled={busy} onClick={() => void mutate(true)}>
            Confirm removal
          </button>
        ) : view ? (
          saved && (
            <button className="wb-primary" disabled={busy || !!issue} onClick={() => act(saved)}>
              <Check />
              Use profile
            </button>
          )
        ) : (
          <button className="wb-primary" disabled={busy || !!issue} onClick={() => void mutate()}>
            {state === "import" ? "Install profile" : saved ? "Save changes" : "Save profile"}
          </button>
        )}
      </footer>
    </Modal>
  );
}
