import { z } from "zod";
import { createHash } from "node:crypto";
import type { Verification } from "./verification";
import { changedCheck } from "./check-inputs";

const label = z
  .string()
  .trim()
  .min(1)
  .max(220)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const check = z.number().int().min(0).max(127);
// This path will be materialised in a disposable checkout. Reject magic Git
// pathspecs, hidden directories, device names and non-test filenames.
export function testPath(file: string) {
  const segments = file.split("/");
  return (
    file.length <= 220 &&
    segments.every(
      (part) =>
        /^[a-z0-9_][a-z0-9_.-]*$/i.test(part) &&
        !/\.$/.test(part) &&
        !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part) &&
        !/^(?:node_modules|vendor|dist|build)$/i.test(part),
    ) &&
    /(?:^test_[\w.-]+\.py$|(?:\.test|\.spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rb)$|Test\.java$)/.test(
      segments.at(-1)!,
    )
  );
}
const rule = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("check"), label, check }),
  z.strictObject({ kind: z.literal("fix"), label, check, symptom: label }),
  z.strictObject({
    kind: z.literal("regression"),
    label,
    check,
    symptom: label,
    witness: label,
    path: label.refine(testPath),
  }),
  z.strictObject({
    kind: z.literal("changed"),
    label,
    path: label.refine(
      (path) => !path.includes("\\") && !path.split("/").some((p) => !p || p === "." || p === ".."),
    ),
  }),
  z.strictObject({ kind: z.literal("review"), label }),
]);
export type Criterion = z.infer<typeof rule>;
export type RegressionTest = Extract<Criterion, { kind: "regression" }>;
export type TestReplay = { file: string; blob: string; exit: number; duration: number; matched: boolean };
export type AcceptanceRequest = {
  criteria: Criterion[];
  baseline: boolean;
  approved: true;
  commands: string[];
};
export type Comparison = "fixed" | "review" | "regression" | "existing" | "passing" | "failed";
export type Proof = {
  state: "passed" | "missing" | "review" | "confirmed" | "exception";
  detail: string;
  changedCheck?: string;
};
export interface Acceptance {
  criteria: Criterion[];
  baseline: boolean;
  checksId: string;
  original?: { revision: string; passed: boolean[]; matched: boolean[] };
  result?: { revision: string; changes: Comparison[]; proofs: Proof[]; replay?: TestReplay };
}
const digest = (commands: readonly string[]) =>
  createHash("sha256").update(JSON.stringify(commands)).digest("hex");

export function approveCriteria(input: unknown, commands: readonly string[]): Acceptance {
  const parsed = z
    .strictObject({
      approved: z.literal(true),
      criteria: z.array(rule).max(12),
      baseline: z.boolean(),
      commands: z.array(z.string()).max(128),
    })
    .safeParse(input);
  if (!parsed.success) throw Error("Review up to 12 complete criteria and approve them before starting.");
  const { criteria, baseline, commands: expected } = parsed.data;
  if (
    !commands.length ||
    digest(expected) !== digest(commands) ||
    criteria.some((c) => "check" in c && c.check >= commands.length)
  )
    throw Error("Verification commands changed. Review the criteria again.");
  if (criteria.filter((c) => c.kind === "regression").length > 1)
    throw Error("Choose one new regression test per task.");
  if (
    criteria.some(
      (c) =>
        c.kind === "regression" &&
        (c.symptom.includes(c.witness) ||
          c.witness.includes(c.symptom) ||
          c.witness.length < 4 ||
          c.symptom.length < 4),
    )
  )
    throw Error("Use failure and success text of at least four characters. Neither can contain the other.");
  if (!baseline && !criteria.length) throw Error("Add a criterion or request a baseline.");
  if (new Set(criteria.map((c) => c.label.toLowerCase())).size !== criteria.length)
    throw Error("Give each criterion a distinct name.");
  return {
    criteria,
    baseline: baseline || criteria.some((c) => c.kind === "fix" || c.kind === "regression"),
    checksId: digest(commands),
  };
}

export function validateAcceptance(state: Acceptance, commands: readonly string[]) {
  if (!state || state.checksId !== digest(commands))
    throw Error("Task checks changed. Review the goal and start a new task.");
  const clean = approveCriteria(
    { criteria: state.criteria, baseline: state.baseline, approved: true, commands },
    commands,
  );
  if (clean.baseline !== state.baseline) throw Error("Reproduction requires a baseline.");
}

function commandResults(
  state: Acceptance,
  verify: Verification,
  commands: readonly string[],
  revision: string,
) {
  validateAcceptance(state, commands);
  // The git check occupies position zero. Repository plugins follow the approved commands.
  if (
    verify.stale ||
    verify.revision !== revision ||
    verify.checks[0]?.name !== "Git diff --check" ||
    commands.some((name, i) => verify.checks[i + 1]?.name !== name || verify.checks[i + 1].plugin)
  )
    throw Error("Verification does not match the approved command list and revision.");
  const results = verify.checks.slice(1, commands.length + 1);
  // A policy rejection has no exit code. Timeouts and killed processes report
  // null, even if the output already contains the expected diagnostic.
  if (
    results.some((c) => !Number.isInteger(c.exitCode) || c.exitCode! < 0 || c.passed !== (c.exitCode === 0))
  )
    throw Error(
      "A check was blocked, interrupted or incomplete. Run it to completion before comparing results.",
    );
  return results;
}

export function recordBaseline(
  state: Acceptance,
  verify: Verification,
  commands: readonly string[],
  revision: string,
) {
  const checks = commandResults(state, verify, commands, revision);
  if (!verify.checks[0].passed || verify.checks.some((c) => c.plugin && !c.passed))
    throw Error("Baseline blocked by Git or project policy.");
  const matched = state.criteria.map(
    (c) => c.kind === "fix" && !checks[c.check].passed && checks[c.check].output.includes(c.symptom),
  );
  const missing = state.criteria.findIndex((c, i) => c.kind === "fix" && !matched[i]);
  if (missing !== -1)
    throw Error(
      "Could not reproduce criterion " + (missing + 1) + " on the original checkout. No edits attempted.",
    );
  for (const c of state.criteria)
    if (c.kind === "regression" && (!checks[c.check].passed || checks[c.check].output.includes(c.witness)))
      throw Error(
        "A new test needs a passing baseline without its success text. Use an existing failure criterion if the check is already failing.",
      );
  state.original = { revision, passed: checks.map((c) => c.passed), matched };
}

export function scoreCriteria(
  state: Acceptance,
  verify: Verification,
  commands: readonly string[],
  revision: string,
  files: readonly string[],
  replay?: TestReplay,
  existing: readonly string[] = files.filter((file) => file !== replay?.file),
) {
  const checks = commandResults(state, verify, commands, revision);
  const before = state.original;
  if (
    state.baseline &&
    (!before ||
      before.passed.length !== checks.length ||
      before.revision.split(":")[0] !== revision.split(":")[0] ||
      before.revision.split(":")[2] !== revision.split(":")[2])
  )
    throw Error("Baseline and candidate must use the same starting commit and target.");
  const changes: Comparison[] = checks.map(({ passed }, i) =>
    passed
      ? before?.passed[i] === false
        ? "fixed"
        : "passing"
      : !before
        ? "failed"
        : before.passed[i]
          ? "regression"
          : "existing",
  );
  const proofs = state.criteria.map((c, i): Proof => {
    if (c.kind === "regression") {
      const check = checks[c.check];
      const ok =
        files.includes(c.path) &&
        before?.passed[c.check] === true &&
        replay?.file === c.path &&
        replay.matched &&
        replay.exit > 0 &&
        check.passed &&
        check.output.includes(c.witness) &&
        !check.output.includes(c.symptom);
      return {
        state: ok ? "passed" : "missing",
        detail: ok
          ? "Original failed with expected text · candidate passed · " + replay!.blob.slice(0, 12)
          : !replay
            ? "New test not replayed. Check the file path and the success text."
            : !replay.matched
              ? "Expected failure absent on original code"
              : "Candidate did not show the required success text.",
      };
    }
    if (c.kind === "review") return { state: "review", detail: "Needs a human decision" };
    if (c.kind === "changed") return { state: files.includes(c.path) ? "passed" : "missing", detail: c.path };
    const ok =
      checks[c.check].passed &&
      (c.kind !== "fix" || (changes[c.check] === "fixed" && before?.matched[i] === true));
    return { state: ok ? "passed" : "missing", detail: "Check " + (c.check + 1) + " · " + changes[c.check] };
  });
  // Only after proving the expected behavior. Missing or failing evidence
  // must never become confirmable just because a runner changed.
  for (const [i, c] of state.criteria.entries()) {
    if (proofs[i].state !== "passed" || (c.kind !== "fix" && c.kind !== "regression")) continue;
    const path = changedCheck(commands[c.check], existing, c.kind === "fix");
    if (!path) continue;
    changes[c.check] = "review";
    proofs[i] = {
      state: "review",
      detail: "Check " + (c.check + 1) + " passed. Verify that it still tests the original behavior.",
      changedCheck: path.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "�").slice(0, 240),
    };
  }
  state.result = { revision, changes, proofs, ...(replay && { replay }) };
}

export function resolved(state: Acceptance, revision?: string) {
  const proof = state.result;
  return (
    !!proof &&
    proof.revision === revision &&
    proof.proofs.length === state.criteria.length &&
    proof.proofs.every((p) => ["passed", "confirmed", "exception"].includes(p.state))
  );
}
export function signOff(state: Acceptance, revision: string, input: unknown) {
  const decisions = z
    .array(z.strictObject({ index: check, decision: z.enum(["confirmed", "exception"]), note: label }))
    .min(1)
    .max(12)
    .safeParse(input);
  const proof = state.result;
  if (!decisions.success || !proof || proof.revision !== revision || resolved(state, revision))
    throw Error("Review the current criteria and explain each decision.");
  const next = structuredClone(state);
  for (const d of decisions.data) {
    const item = next.result!.proofs[d.index];
    if (!item || (item.state !== "review" && !(item.state === "missing" && d.decision === "exception")))
      throw Error("An unmet condition requires an explicit exception.");
    item.state = d.decision;
    item.detail = d.note;
  }
  if (!resolved(next, revision)) throw Error("Decide every open criterion before continuing.");
  return next;
}
export function acceptancePrompt(a?: Acceptance) {
  if (!a) return "";
  return a.criteria.length
    ? "Acceptance criteria approved for this task. Leave verification settings intact.\n" +
        a.criteria
          .map(
            (c, i) =>
              i +
              1 +
              ". " +
              c.label +
              " [" +
              (c.kind === "regression"
                ? "add " +
                  c.path +
                  " as an independent test first. It must fail on the original code with " +
                  c.symptom +
                  " and pass after the fix with " +
                  c.witness +
                  " in check " +
                  (c.check + 1) +
                  ". Do not change the test runner."
                : c.kind === "review"
                  ? "human review"
                  : c.kind === "changed"
                    ? "change " + c.path
                    : "check " +
                      (c.check + 1) +
                      (c.kind === "fix" ? ", reproduced failure: " + c.symptom : "")) +
              "]",
          )
          .join("\n")
    : "";
}
