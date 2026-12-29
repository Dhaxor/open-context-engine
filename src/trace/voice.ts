// Speech is untrusted text. The small grammar below can only navigate to a
// read-only view or fill out a draft; it deliberately has no "run" action.
export const destinations = {
  focus: "session",
  review: "review",
  explore: "explore",
  fleet: "fleet",
  inbox: "inbox",
  timeline: "timeline",
  reports: "reports",
  "task board": "board",
} as const;
export interface SpokenTask {
  kind: "task";
  goal: string;
  plan: boolean;
  criteria: string[];
}
export type VoicePreview =
  | SpokenTask
  | { kind: "find"; query: string }
  | { kind: "open"; page: (typeof destinations)[keyof typeof destinations]; title: string };

export function voicePreview(transcript: string): VoicePreview | undefined {
  if (
    transcript.length > 12000 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(transcript)
  )
    return;
  const phrase = transcript
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.]$/, "")
    .replace(/^please /i, "");
  const jump = /^(?:open|show|go to) (?:the )?(.+)/i.exec(phrase);
  if (jump) {
    const title = jump[1].toLowerCase();
    if (Object.hasOwn(destinations, title))
      return { kind: "open", title, page: destinations[title as keyof typeof destinations] };
    return;
  }
  const find = /^(?:search|look in) (?:(?:this|the) )?(?:project|repo|repository|codebase) for (.+)/i.exec(
    phrase,
  );
  if (find) return find[1].length <= 160 ? { kind: "find", query: find[1] } : undefined;
  const task = /^(create a task|new task|draft a task|plan(?: a task)?)(?:: | (?:to )?)(.+)$/i.exec(phrase);
  if (!task || /^[!/@]/.test(task[2])) return;
  const [goal, ...criteria] = task[2].split(/(?:[.!?;,] | (?:and |then )?)(?:also )?verify that /i);
  if (!goal || criteria.length > 12 || criteria.some((s) => !s || s.length > 220)) return;
  return { kind: "task", goal, plan: /^plan/i.test(task[1]), criteria };
}

export function voiceText(transcript: string) {
  // Preserve e-mail addresses but keep @file syntax from pinning a path.
  const text = transcript.trim().replace(/(^|\s)@(?=[^\s@])/g, "$1@ ");
  return /^[!/]/.test(text) ? "Dictation · " + text : text;
}
