/**
 * What a Trace front end needs from whatever carries its events and commands.
 *
 * Studio in a browser talks to `oce trace` over HTTP + EventSource (client.ts).
 * The VS Code extension runs the very same TraceSession in its extension host
 * and carries the same envelopes over webview postMessage. Both are this
 * interface, so a surface never knows — or cares — which wire it is on.
 */

import type { ApprovalDecision, ApprovalMode, TraceEnvelope } from "../protocol";

export type EvidenceAnchor = { revision: string; column?: number };

export interface TraceTransportHandlers {
  onEvent: (envelope: TraceEnvelope) => void;
  /** Browser only. Pin the session selected by the first HTTP snapshot. */
  onScope?: (address: string) => void;
  onConnectionChange: (connected: boolean) => void;
  onError?: (message: string) => void;
  /** The session behind the stream was replaced (a rebuilt or new conversation)
   *  and its sequence restarted: drop view state before the replay arrives. */
  onReset?: () => void;
}

export type ContextAction = "pin" | "unpin" | "evict" | "restore";

export interface SessionSummary {
  primary?: boolean;
  createdAt?: string;
  activityAt?: string;
  existingBranch?: boolean;
  id: string;
  title: string;
  status: "starting" | "ready" | "failed" | "closed";
  branch?: string;
  error?: string;
  changedFiles: number;
  running: boolean;
  needsApproval?: boolean;
  active: boolean;
}

/** The first list response also advertises the capabilities of this host. */
export interface StudioSessions {
  sessions: SessionSummary[];
  parallel: boolean;
  projects?: string[];
  inbox?: import("../inbox").InboxItem[];
  alerts?: import("../alerts").AlertSignal[];
  tasks?: import("../tasks").Task[];
  workers?: number;
  canManagePlugins?: boolean;
  canManageRoutines?: boolean;
  issueComments?: boolean;
  canImportHistory?: boolean;
  peerReview?: boolean;
  liveReview?: boolean;
  phoneState?: { state: import("../phone").PhonePanel["state"]; project?: number };
  observerStates?: import("../observer-access").AccessPanel["state"][];
  localGit?: boolean;
  resumeScheduled?: boolean;
  prepare?: string;
  checkMode?: import("../verification").CheckMode;
  checkCleanup?: ReturnType<typeof import("../../agent/command-runner").checkCleanup>;
  github?: string;
  terminal?: boolean;
  inspectApp?: string;
  inspectStatic?: string;
  inspectServer?: string;
  commands?: string[];
}

export interface TraceTransport {
  readonly editor?:boolean;
  chooseCheck?: (command:string)=>Promise<boolean>;
  command?(name:"settings"):Promise<unknown>;
  connect(): void;
  stop(): void;
  /** Point at a different session (null = the host's active one). The cursor
   *  resets: each session numbers its own events. */
  switchTo(sessionId: string | null): void;
  getSessionId(): string | null;

  sessions(): Promise<StudioSessions>;
  workspace?(action: string, fields?: Record<string,unknown>, signal?:AbortSignal, notify?:boolean): Promise<any>;
  switchProject?(index: number, session?: string|null): void;
  task?(control: string, id: string, fields?: Record<string,unknown>, notify?: boolean): Promise<any>;
  createSession(title: string): Promise<any>;
  reviewSession(id: string): Promise<any>;
  revertHunk?(id:string,revision:string,index:number): Promise<any>;
  verifySession?(id: string, revision: string): Promise<any>;
  landSession(id: string, revision?: string): Promise<any>;
  closeSession(id: string, discardChanges?: boolean): Promise<any>;

  files(query: string): Promise<string[]>;
  prompt(text: string): Promise<any>;
  shell(command: string, capture?: boolean): Promise<any>;
  mention(paths: string[]): Promise<any>;
  interrupt(): Promise<any>;
  approve(id: string, decision: ApprovalDecision): Promise<any>;
  setMode(mode: ApprovalMode): Promise<any>;
  compact(): Promise<any>;
  reset(): Promise<any>;
  rewind(hash: string): Promise<any>;
  context(action: ContextAction, entryId: string): Promise<any>;
}

/**
 * The few things a surface has to ask of its container rather than do itself.
 *
 * A browser tab can `window.confirm` and has a clipboard; a VS Code webview can
 * do neither (both are silently unavailable there) but can open a file at a
 * line, which is what a citation should do. Defaults are the browser's.
 */
export interface StudioHost {
  confirm(message: string): Promise<boolean>;
  ask(message: string, placeholder?: string): Promise<string | null>;
  /** A `path:line` citation was clicked. */
  openFile(path: string, line: number,anchor?:EvidenceAnchor): void;
}

export const browserHost: StudioHost = {
  confirm: async message => window.confirm(message),
  ask: async (message, placeholder = "") => window.prompt(message, placeholder),
  // Nothing owns "open in editor" in a browser; the path is what a user
  // actually wants on the clipboard, so give them that rather than a dead click.
  openFile: (path, line) => {
    void navigator.clipboard?.writeText(line ? `${path}:${line}` : path).catch(() => {});
  },
};
