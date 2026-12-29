/**
 * The Trace server — one local HTTP endpoint that every Trace surface talks to.
 *
 * Studio (browser), the desktop shell, and any future client subscribe to the
 * same SSE stream and post the same commands. Built on Node's own `http` with
 * no framework: the MCP transport here already proves the pattern
 * (mcp/server.ts), and a local-first tool has no business pulling a web stack
 * into its dependency tree.
 *
 * Two decisions matter more than the routing:
 *
 *   Replay. `GET /api/events?since=<seq>` resumes exactly where a dropped
 *   connection left off. Sessions that quietly lose their state when a socket
 *   blinks are the loudest complaint about comparable harnesses; the cursor is
 *   the whole fix and it costs one query parameter.
 *
 *   Loopback plus a per-launch token. The server can drive the agent — edit
 *   files, run shell commands — so it binds 127.0.0.1 only and mints a fresh
 *   bearer token each start. The token travels in the URL the CLI opens, so
 *   nothing on the machine can drive your agent by guessing a port.
 */

import * as crypto from "crypto";
import {listenPhone,phoneConfig,type PhoneConfig} from "./phone";
import {companionConfig} from "./companion";
import {listenReview} from "./live-review";
import { ObserverAccess } from "./observer-access";
import {ReferenceGate} from "./reference-gate";
import { localSnapshot, ModelTransfer, unloadLocal } from "./local-models";
import { probeSampleEdit } from "./model-readiness";
import { queryActions, queryWorkspace } from "./workspace-queries";
import {PreviewGate, previewCopy, previewInput, DevelopmentServer, type ServerPreview} from "./server-preview";
import * as fs from "fs";
import { inboxItems, orderInbox } from "./inbox";
import { alertSignals } from "./alerts";
import * as http from "http";
import * as path from "path";
import { ApprovalDecision, ApprovalMode } from "../agent/permissions";
import { SessionRegistry } from "./registry";
import { TraceSession } from "./session";
import { TraceEnvelope } from "./protocol";

export interface TraceServerOptions {
  /** The primary session. Also the default when no `session` is addressed. */
  session: TraceSession;
  /** Present when parallel sessions are available. Absent = single-session. */
  registry?: SessionRegistry;
  projects?: {session: TraceSession; registry?: SessionRegistry}[];
  /** 0 picks a free port — the CLI reads the real one back from `address()`. */
  port?: number;
  host?: string;
  /** Omit to mint one. Pass "" to disable auth (tests only). */
  token?: string;
  /** Directory of built Studio assets. Absent = API only. */
  staticDir?: string;
  phone?:PhoneConfig;
  liveReview?:PhoneConfig;
  issueComments?: boolean;
  issueFeeds?: import("./issue-feeds").IssueFeeds;
  manageModels?: boolean;
  /** Desktop-only confirmation. The renderer cannot authorize a pull by itself. */
  reviewModelDownload?: import("./local-models").ReviewModelDownload;
  inspectApp?: string;
  inspectStatic?: string;
  inspectServer?: ServerPreview;
  onLog?: (message: string) => void;
}

export interface TraceServer {
  url: string;
  port: number;
  token: string;
  server: http.Server;
  close: () => Promise<void>;
}

/** POST-only routes, so a GET against one answers 405 rather than 404. */
const COMMAND_ROUTES = new Set([
  "/api/prompt", "/api/interrupt", "/api/approve", "/api/context",
  "/api/rewind", "/api/mode", "/api/compact", "/api/reset",
  "/api/shell", "/api/mention", "/api/workspace",
  // /api/sessions answers GET too, so it is deliberately absent here.
]);

const APPROVAL_DECISIONS = new Set<ApprovalDecision>(["allow", "always", "deny"]);
const APPROVAL_MODES = new Set<ApprovalMode>(["suggest", "auto-edit", "full-auto"]);
/** Comfortably under the 30s most proxies idle out at, and cheap. */
const HEARTBEAT_MS = 15_000;

export async function startTraceServer(opts: TraceServerOptions): Promise<TraceServer> {
  let inspecting=false;
  const references=new ReferenceGate();
  const devServer=new DevelopmentServer();
  const previews=opts.inspectServer ? new PreviewGate(opts.inspectServer) : undefined;
  let launch: {controller:AbortController;done:Promise<unknown>}|undefined;
  const projects = opts.projects ?? [opts];
  const project = (url: URL) => {
    const id = url.searchParams.get("project") ?? "0";
    return projects[/^(0|[1-9]\d*)$/.test(id) ? Number(id) : -1];
  };
  const token = opts.token ?? crypto.randomBytes(24).toString("base64url");

  /**
   * Which session a request addresses. `?session=<id>` selects one explicitly;
   * otherwise the registry's active session, falling back to the primary. An
   * unknown id is an error rather than a silent fall-through to the default —
   * quietly prompting the wrong agent would be much worse than a 404.
   */
  const resolveSession = (url: URL): { session?: TraceSession; error?: string } => {
    const { registry, session } = project(url);
    const id = url.searchParams.get("session");
    if (!id) return { session: registry?.active() ?? session };
    if (!registry && session.meta().id === id) return { session };
    const found = registry?.get(id);
    return found ? { session: found } : { error: `No session ${id}` };
  };
  const host = opts.host ?? "127.0.0.1";
  const log = opts.onLog ?? (() => {});
  const openStreams = new Set<http.ServerResponse>();
  // Browser preconnects can sit before a request, and a partial upload can
  // hold the parser open. Drain accepted operations, never wait for a client
  // to start or finish sending a request after shutdown.
  const sockets = new Set<import("node:net").Socket>();
  const active = new Map<http.ServerResponse, http.IncomingMessage>();
  const transfers = new ModelTransfer();
  const desktopReview = !!opts.reviewModelDownload;
  const localControl = !!token && ["127.0.0.1","localhost","::1"].includes(host);
  if(opts.issueFeeds && (!localControl || !opts.staticDir || projects.length!==1 || !projects[0].registry))
    throw Error("Issue feeds require authenticated loopback Studio and one Git project.");
  if(opts.issueFeeds)projects[0].registry?.connectEventFeeds?.(opts.issueFeeds);
  let comments:import("./issue-comments").IssueComments|undefined;
  if(opts.issueComments){
    if(!localControl || !opts.staticDir || projects.length!==1 || !projects[0].registry)
      throw Error("Issue comments require authenticated loopback Studio and one Git project.");
    const {IssueComments}=await import("./issue-comments");
    const github=projects[0].registry.githubComments();
    comments=new IssueComments([...(github?[github]:[]),...(opts.issueFeeds?.commentChannels()??[])]);
  }
  if(opts.phone&&(!localControl||!opts.staticDir))throw Error("Phone pairing requires loopback Studio.");
  if (opts.liveReview && (!localControl || !opts.staticDir || !projects.some(p=>p.registry))) throw Error("Live reviews require authenticated loopback Studio with a Git project.");
  if (opts.liveReview && opts.phone && (opts.liveReview.origin===opts.phone.origin || opts.liveReview.port===opts.phone.port)) throw Error("Use different origins and ports for review and phone access.");
  let reviewer:Awaited<ReturnType<typeof listenReview>>|undefined;
  let companion:Awaited<ReturnType<typeof listenPhone>>|undefined;
  const observers = new Map(projects.map(p => [p,new ObserverAccess()] as const));
  let closing = false;

  const server = http.createServer((req, res) => {
    if (closing) { res.writeHead(503, { Connection: "close" }); res.end(); return; }
    active.set(res, req);
    const finished = () => {
      if (active.delete(res) && closing) server.closeIdleConnections();
    };
    res.once("finish", finished);
    res.once("close", finished);
    void handle(req, res).catch(err => {
      const message = failureMessage(err);
      log(`trace server error: ${message}`);
      // The real reason, not "Internal error". This endpoint is loopback-only
      // and token-gated, so there is nobody to leak it to — and an opaque 500
      // turns a one-line diagnosis into an expedition.
      if (!res.headersSent) sendJson(res, 500, { error: message });
      else res.end();
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const route = url.pathname;

    if (route === "/health") return sendJson(res, 200, { ok: true });

    if (route.startsWith("/api/")) {
      // EventSource cannot set headers, so the stream accepts the token as a
      // query parameter. It never leaves the loopback interface.
      if (!authorized(req, url, token)) return sendJson(res, 401, { error: "Unauthorized" });
      if (!project(url)) return sendJson(res, 404, { error: "Project is not open." });
      return route === "/api/events" && req.method === "GET"
        ? streamEvents(req, res, url)
        : handleApi(req, res, url, route);
    }

    if (opts.staticDir) return serveStatic(res, opts.staticDir, route, req.headers["if-none-match"]);
    return sendJson(res, 404, { error: "Not found" });
  }

  function streamEvents(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    const target = resolveSession(url);
    if (!target.session) return sendJson(res, 404, { error: target.error });
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // Node buffers small writes; SSE needs them out immediately.
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    const raw = url.searchParams.get("since");
    const since = raw !== null && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : undefined;
    const studio=url.searchParams.get("view")==="studio";
    const address=studio && (url.searchParams.get("session") || project(url).registry?.activeId_() || target.session.meta().id);
    const unsubscribe = target.session.subscribe(env => writeEvent(res,
      address && env.seq===0 ? {...env,routeSession:address} : env), since, studio);

    const heartbeat = setInterval(() => {
      // A comment frame keeps the connection warm without entering the event
      // stream, so clients never see a synthetic message.
      try { res.write(": ping\n\n"); } catch {}
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    openStreams.add(res);
    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      openStreams.delete(res);
    };
    // IncomingMessage.close can mean the request body finished. The
    // response owns an SSE subscription until its connection actually ends.
    res.once("close", cleanup);
  }

  async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL, route: string): Promise<void> {
    const { session, registry } = project(url);
    if (req.method === "GET") {
      // The session list is about the registry, not about any one session.
      if (route === "/api/sessions") {
        const roster = session.workspaceTools ? projects.map((p,i) => {
          const sessions = p.registry?.list() ?? [soloSummary(p.session)];
          const rows = inboxItems(i,sessions,p.registry?.taskInfo().tasks ?? []);
          return {rows, alerts: alertSignals(i,sessions,rows)};
        }) : [];
        const extra = session.workspaceTools ? {
          inbox: orderInbox(roster.flatMap(r=>r.rows)),
          alerts: roster.flatMap(r=>r.alerts),
          canManagePlugins: localControl && !!registry,
          canImportHistory: localControl && !!registry?.canImportHistory && !!opts.staticDir && req.headers.authorization==="Bearer "+token,
          liveReview: !!reviewer && !!registry && localControl && req.headers.authorization==="Bearer "+token,
          peerReview: localControl && !!registry && !!opts.staticDir && req.headers.authorization==="Bearer "+token,
          issueComments: !!comments && req.headers.authorization==="Bearer "+token,
          canManageRoutines: localControl && !!registry && !!token && req.headers.authorization==="Bearer "+token,
          phoneState:localControl && req.headers.authorization==="Bearer "+token ? companion?.phone.state():undefined,
          observerStates: localControl ? projects.map(p=>observers.get(p)!.view().state) : undefined,
          terminal: !!session.terminal,
          inspectApp:opts.inspectApp,
          inspectStatic:opts.inspectStatic,
          inspectServer:opts.inspectServer?.route,
          projects: projects.map(p => p.session.meta().workspace),
          ...registry?.taskInfo(),
        } : {};
        if (!registry) {
          return sendJson(res, 200, { ...extra, sessions: [{ ...soloSummary(session) }], parallel: false });
        }
        if (registry.list().length > 1) await registry.refreshChanges();
        return sendJson(res, 200, { ...extra, sessions: registry.list(), parallel: true });
      }

      const target = resolveSession(url);
      if (!target.session) return sendJson(res, 404, { error: target.error });
      const s = target.session;
      switch (route) {
        case "/api/session":
          return sendJson(res, 200, { meta: s.meta(), phase: s.getPhase(), cursor: s.cursor() });
        case "/api/checkpoints":
          return sendJson(res, 200, { checkpoints: s.checkpoints() });
        case "/api/since": {
          const seq = Number(url.searchParams.get("seq") ?? 0);
          return sendJson(res, 200, { events: s.since(Number.isFinite(seq) ? seq : 0), cursor: s.cursor() });
        }
        case "/api/files":
          // Answers per keystroke for the composer's `@` menu, so it stays a
          // ranked lookup over already-indexed paths — never a disk walk.
          return sendJson(res, 200, { files: s.files(url.searchParams.get("q") ?? "") });
        default:
          // A command route reached with the wrong verb is a client bug worth
          // naming, not a missing endpoint.
          return COMMAND_ROUTES.has(route)
            ? sendMethodNotAllowed(res)
            : sendJson(res, 404, { error: "Not found" });
      }
    }
    if (req.method !== "POST") return sendMethodNotAllowed(res);

    let body: any;
    try {
      body = await readJson(req);
    } catch {
      return sendJson(res, 400, { error: "Malformed JSON body" });
    }

    if (route === "/api/sessions" && body?.profile !== undefined && !localControl)
      return sendJson(res,403,{error:"Profiles require authenticated loopback Studio."});
    if (route === "/api/sessions") return handleRegistry(res, body, registry);

    const target = resolveSession(url);
    if (!target.session) return sendJson(res, 404, { error: target.error });
    const s = target.session;
    if(route==="/api/workspace"&&body?.action==="phone"){
      if(!localControl||!companion||!token||req.headers.authorization!=="Bearer "+token)return sendJson(res,403,{error:"Phone pairing requires --phone-port and authenticated Studio."});
      const id=url.searchParams.get("session")||registry?.activeId_()||s.meta().id;
      try{
        return sendJson(res,200,companion.phone.manage({project:projects.indexOf(project(url)),session:id,trace:s,registry},body.change));
      }catch(err){return sendJson(res,409,{error:failureMessage(err)})}
    }
    if (route === "/api/workspace" && body?.action==="observer") {
      if (!localControl || !token || req.headers.authorization !== "Bearer " + token)
        return sendJson(res,403,{error:"Observer access requires authenticated loopback Studio."});
      try {
        const access = observers.get(project(url))!;
        return sendJson(res,200,await access.manage(s,registry,body.change));
      } catch(err) {
        return sendJson(res,409,{error:failureMessage(err)});
      }
    }
    if (route === "/api/workspace" && s.workspaceTools) {
      const tools = s.workspaceTools;
      const file = String(body?.file ?? "");
      try {
        if(queryActions.has(body?.action)){
          const controller=new AbortController();
          const cancel=()=>controller.abort();
          res.once("close",cancel);
          try{return sendJson(res,200,await queryWorkspace(s,body,controller.signal,projects,project(url)));}
          finally{res.off("close",cancel);}
        }
        switch (body?.action) {
          case "issue-comments": {
            if(!comments || !localControl || !registry || !token || req.headers.authorization!=="Bearer "+token)
              return sendJson(res,403,{error:"Enable reviewed issue comments on loopback Studio."});
            const controller=new AbortController();
            const cancel=()=>controller.abort();
            res.once("close",cancel);
            try{return sendJson(res,200,await comments.act(body.change,controller.signal));}
            finally{res.removeListener("close",cancel);}
          }
          case "issue-feeds": {
            if (!opts.issueFeeds && body.op==="sources") return sendJson(res,200,[]);
            if (!opts.issueFeeds || !localControl || !opts.staticDir || !registry || !token || req.headers.authorization!=="Bearer "+token)
              return sendJson(res,403,{error:"Issue feeds require authenticated loopback Studio."});
            if(body.op==="sources") return sendJson(res,200,opts.issueFeeds.sources);
            const controller=new AbortController();
            const cancel=()=>controller.abort();
            res.once("close",cancel);
            try {
              if (body.op==="list") return sendJson(res,200,await opts.issueFeeds.read(body.source,controller.signal));
              if (body.op==="verify") return sendJson(res,200,await opts.issueFeeds.verify(body.receipts,controller.signal));
              return sendJson(res,400,{error:"Unknown issue action."});
            } finally {res.removeListener("close",cancel);}
          }
          case "target-source":
            if(!localControl || !body.target || typeof body.target!=="object")throw Error("Choose an element in the local inspector.");
            return sendJson(res,200,tools.targetSources(body.target));
          case "controls": {
            if(!localControl || !token || req.headers.authorization!=="Bearer "+token)throw Error("Workspace controls require authenticated loopback Studio.");
            const {environmentRecord,environmentDiff,parseEnvironment}=await import("./environment");
            const environment=environmentRecord(s.meta().workspace,file=>tools.gitPathAllowed(file));
            const report=await s.auditSummary();
            const changes=body.compare===undefined?undefined:environmentDiff(parseEnvironment(body.compare),environment);
            return sendJson(res,200,{environment,report,changes});
          }
          case "timeline": {
            if (!localControl || !registry || !token || req.headers.authorization !== "Bearer "+token)
              throw Error("Timeline comparisons and branches require authenticated loopback Studio.");
            if (!["diff", "preview", "branch"].includes(body.op) || typeof body.to !== "string" || (body.from!==undefined && typeof body.from!=="string"))
              throw Error("Choose a checkpoint and a timeline action.");
            return sendJson(res, 200, await registry.checkpointAction(s,body.op,body.to,body.from,body.revision,body.withEdits===true));
          }
          case "imported-history":
            if (!localControl || !opts.staticDir || !registry || !token || req.headers.authorization !== "Bearer "+token)
              throw Error("Imports require authenticated loopback Studio.");
            return sendJson(res,200,registry.importedHistory(body.change));
          case "collaborate":
            if (!reviewer||!localControl||!registry||!token||req.headers.authorization!=="Bearer "+token)
              throw Error("Collaboration requires --review-port and authenticated Studio.");
            if (body.change?.op !== "stop" && body.id !== s.meta().id) throw Error("Reopen the original session before sharing.");
            return sendJson(res, 200, reviewer.pair.manage(registry,s,body.change));
          case "live-review":
            if (!reviewer||!localControl||!registry||!token||req.headers.authorization!=="Bearer "+token)
              throw Error("Live review requires --review-port and authenticated Studio.");
            return sendJson(res,200,await reviewer.reviews.manage({registry,id:String(body.id),revision:String(body.revision)},body.change));
          case "peer-review":
            if(!localControl || !registry || !token || req.headers.authorization!=="Bearer "+token)
              throw Error("Peer review requires authenticated loopback Studio.");
            return sendJson(res,200,await registry.peerReview(String(body.id),String(body.revision),body.change));
          case "engineering":
            if (!localControl || !registry || !token || req.headers.authorization!=="Bearer "+token)
              throw Error("Engineering events require authenticated loopback Studio.");
            return sendJson(res,200,await registry.engineering(body.change));
          case "routines":
            if (!localControl || !registry || !token || req.headers.authorization!=="Bearer "+token)
              throw Error("Routines require authenticated loopback Studio.");
            return sendJson(res,200,registry.routines(body.change));
          case "skills":
            if (!localControl || !registry || !token || req.headers.authorization !== "Bearer "+token)
              throw Error("Skills require authenticated loopback Studio.");
            return sendJson(res,200,registry.skills(body.change));
          case "plugins":
            if (!localControl || !registry) throw Error("Plugins require authenticated loopback Studio.");
            return sendJson(res,200,registry.plugins(body.change));
          case "syncMemory":
            if (!localControl || !registry || !token || req.headers.authorization!=="Bearer "+token ||
                body.approved!==true || s.meta().id!==body.session)
              throw Error("Review the memory in this session before importing.");
            tools.syncMemory(body.item,body.expected);
            return sendJson(res, 200, {ok:true});
          case "profiles":
            if (!localControl || !registry) throw Error("Profiles require authenticated loopback Studio.");
            return sendJson(res,200,registry.profiles(s,body.change) ?? null);
          case "worker-conflict":
            if (!registry) throw Error("Project unavailable.");
            return sendJson(res,200,registry.tasks.conflicts.inspect(String(body.id),body.conflictTicket));
          case "reports":
            return sendJson(res,200, registry?.reports(s) ?? { reports: [] });
          case "reference-target":
          case "send-references": {
            if(!token || !["127.0.0.1","localhost","::1"].includes(host))
              throw Error("Start a token-protected loopback Studio to attach files.");
            if(registry?.busy(s)||s.isRunning())throw Error("Wait for the current task to finish.");
            if(body.action==="reference-target"){
              const seq=s.cursor();
              await s.inspectReferenceTarget();
              if(s.cursor()!==seq||s.isRunning()||registry?.busy(s))throw Error("The session changed. Check the destination again.");
              return sendJson(res,200,references.review(s));
            }
            const request=references.consume(s,body);
            void s.prompt(request.text,{references:request.files}).catch(()=>log("Reference turn failed."));
            return sendJson(res,202,{accepted:true});
          }
          case "preview-state":
          case "preview-stop": {
            if(!previews || !localControl || !registry || !token || req.headers.authorization!=="Bearer "+token)
              throw Error("Preview control requires authenticated loopback Studio.");
            if(body.action==="preview-stop"){
              if(inspecting)throw Error("Stop the current capture first.");
              await devServer.stop();
            }
            return sendJson(res,200,devServer.state(s));
          }
          case "preview-review":
          case "preview-start": {
            if (!previews || !opts.inspectServer || !registry || projects.length!==1 || !token || req.headers.authorization!=="Bearer "+token ||
              !["127.0.0.1","localhost","::1"].includes(host) || !tools.gitAllowed())
              throw Error("Server preview unavailable under current settings.");
            if (inspecting) throw Error("Another preview is running.");
            inspecting=true;
            const controller=new AbortController();
            const cancel=()=>controller.abort(Error("Preview stopped."));
            res.once("close",cancel);
            try {
              const request=previewInput(body);
              const {cwd,tree,revision,branch}=await registry.previewTree(s,true);
              const copy=await previewCopy(cwd,tree,file=>tools.gitPathAllowed(file));
              if(closing || res.destroyed || !tools.gitAllowed())throw Error("Preview no longer available.");
              const input=devServer.bind(s,revision,copy,request);
              if(body.action==="preview-review")return sendJson(res,200,previews.review(s,revision,copy,input,branch));
              previews.consume(s,revision,copy,input,body.ticket,branch);
              const done=devServer.capture(s,revision,copy,opts.inspectServer,input,controller.signal);
              launch={controller,done};
              return sendJson(res,200,await done);
            } finally {res.off("close",cancel);inspecting=false;launch=undefined;}
          }
          case "inspect": {
            if ((!opts.inspectApp && !opts.inspectStatic) || inspecting) throw Error("Browser inspection is disabled or already running.");
            inspecting=true;
            try {
              const {inspectApp}=await import("./browser");
              const size=body.viewport==="tablet"?"tablet":body.mobile===true;
              if(opts.inspectStatic){
                if(!registry)throw Error("Git project required.");
                const click=body.click??"";
                if(typeof click!=="string" || click.length>100 || /[\x00-\x1f]/.test(click))throw Error("Invalid preview action.");
                const {staticPreview}=await import("./static-preview");
                const {cwd,tree}=await registry.previewTree(s);
                const source=staticPreview(cwd,tree,opts.inspectStatic);
                return sendJson(res,200,await inspectApp("",size,undefined,click?[click]:[],source));
              }
              return sendJson(res,200,await inspectApp(opts.inspectApp!,size));
            } finally {inspecting=false;}
          }
          case "github": {
            if (!registry) throw Error("Git project required.");
            return sendJson(res,200,await registry.delivery(s,String(body.control),body));
          }
          case "terminal": {
            if (!s.terminal || !token || !["127.0.0.1","localhost","::1"].includes(host)) throw Error("Start Trace on loopback with --terminal in a trusted project.");
            if (body.control !== "read" && body.control !== "stop" && (registry?.busy(s) || s.isRunning()))
              throw Error("Wait for the current operation before using the terminal.");
            return sendJson(res,200,s.terminal.handle(String(body.control),body));
          }
          case "accounts": {
            const accounts=s.hub?.accounts;
            if(!localControl||!token||req.headers.authorization!=="Bearer "+token||!accounts||!s.hub||!opts.staticDir)
              throw Error("Open Accounts in authenticated Studio.");
            if(body.scan===true)await accounts.scanLocal();
            if(body.change!==undefined){
              if(projects.some(p=>p.session.isRunning()||p.registry?.list().some(entry=>entry.running)))
                throw Error("Wait for active agents before changing connections.");
              if(body.change?.action==="disconnect"&&s.hub.selected===body.change.id)
                throw Error("Select another agent before disconnecting this account.");
              accounts.change(body.change);
            }
            return sendJson(res,200,{...accounts.list(),hub:s.hub.list()});
          }
          case "localModels": {
            if (!localControl || !s.hub) throw Error("Local models require authenticated loopback Studio.");
            const enabled = s.hub.localEnabled();
            const snapshot = await localSnapshot(enabled, enabled && opts.manageModels === true,s.hub.ollama);
            const hub = snapshot.online ? s.hub.syncLocal(snapshot.models) : s.hub.list();
            return sendJson(res,200,{...snapshot,hub,desktopReview,transfer:transfers.status()});
          }
          case "modelInfo": {
            const name = String(body.name ?? "");
            if (!localControl || !s.hub?.list().engines.some(e=>e.id==="ollama:"+name && e.available))
              throw Error("Refresh the list of installed models.");
            return sendJson(res,200,await s.hub.describeLocal(name));
          }
          case "modelTransfer": {
            if (!localControl || !s.hub?.localEnabled() || !(opts.manageModels || desktopReview))
              throw Error("Enable downloads with --manage-models on loopback Studio.");
            const review = opts.reviewModelDownload;
            if (review && body.control === "review") {
              if (req.headers.authorization !== "Bearer " + token)
                throw Error("Review downloads in the desktop app.");
              const job = await transfers.review(String(body.name ?? ""), s.hub.ollama, async (choice) =>
                !closing && (await review(choice)) && !closing && !res.destroyed,
              );
              return sendJson(res, 200, job);
            }
            if (!review && body.control === "start" && body.approved === true)
              return sendJson(res,200,transfers.start(String(body.name ?? ""), s.hub.ollama));
            if (body.control === "cancel") transfers.cancel(String(body.id ?? ""));
            else if (body.control !== "status") throw Error("Review and confirm the download.");
            return sendJson(res,200,transfers.status());
          }
          case "agents": return sendJson(res, 200, s.hub?.list() ?? null);
          case "discover": return sendJson(res, 200, await s.hub?.discover());
          case "git": {
            if(!registry)throw Error("Source control unavailable.");
            return sendJson(res,200,await registry.sourceControl(s,String(body.control),body));
          }
          case "repairs": {
            try { return sendJson(res,200,registry?.repairMemory() ?? []); }
            catch { throw Error("Could not read this project's repair memory."); }
          }
          case "decideRepair": {
            if(!registry || s.isRunning() || registry.busy(s))throw Error("Choose an idle project.");
            if(typeof body.id!=="string" || typeof body.version!=="string" || !["approve","pause","forget"].includes(body.decision))
              throw Error("Choose a saved repair and a decision.");
            return sendJson(res,200,registry.repairMemory({id:body.id,version:body.version,action:body.decision}));
          }
          case "clearOutcomes": tools.forgetOutcomes(); return sendJson(res,200,[]);
          case "setConvention": {
            if (s.isRunning() || registry?.busy(s)) throw Error("Wait for the current task.");
            return sendJson(res,200,tools.rulesFor(file,{version:body.version,key:body.key,accept:body.accept},body.local===true));
          }
          case "note": {
            const rows = tools.changeNote(file, body.text, body.remove, body.replace, body.version, body.control);
            return sendJson(res, 200, body.version ? tools.decisions(file) : rows);
          }
        }
        if (s.isRunning() || registry?.busy(s)) throw Error("Wait for the current task.");
        if ((body?.action === "modelProbe" || body?.action === "modelUnload") && s.hub) {
          if (!localControl || !s.hub.localEnabled()) throw Error("Enable --hub ollama on loopback Studio.");
          const name=String(body.name ?? "");
          const model=s.hub.list().engines.find(e=>e.id==="ollama:"+name && e.available);
          if(!model || model.digest!==body.digest) throw Error("Model changed. Refresh Local models.");
          if(body.action==="modelUnload"){
            if(!opts.manageModels||body.approved!==true||!model.digest)throw Error("Review memory release first.");
            if(projects.some(p=>p.session.isRunning() || p.registry?.list().some(entry=>entry.running)))
              throw Error("Wait for active agents to finish.");
            s.editing=true;
            try { await unloadLocal(name,model.digest,s.hub.ollama);return sendJson(res,200,{ok:true}); }
            finally{s.editing=false;}
          }
          const sample=body.sample===true;
          if(sample && (!model.digest || body.approved!==true))throw Error("Review the sample edit first.");
          const controller=new AbortController();
          const cancel=()=>controller.abort();
          res.once("close",cancel);
          s.editing=true;
          try {
            const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(120000)]);
            const probe=sample
              ? await probeSampleEdit(s.hub.caller("ollama:"+name,true)!,signal).catch(()=>{
                  throw Error(signal.aborted ? "Sample edit stopped. Try a smaller model or check the runtime." : "Could not complete the sample. Refresh Local models and check Ollama.");
                })
              : await s.hub.probeLocal(name,signal);
            const snapshot=await localSnapshot(true, !!opts.manageModels,s.hub.ollama);
            if(sample && (!snapshot.online || !snapshot.models.some(m=>m.name===name && m.digest===model.digest)))
              throw Error("Model changed during the sample. Refresh Local models.");
            return sendJson(res,200,{...snapshot,probe,hub:s.hub.list(),desktopReview,transfer:transfers.status()});
          }finally{s.editing=false;res.off("close",cancel);}
        }
        if (body?.action === "handoff") return sendJson(res,200,s.handoff(String(body.agent)));
        if (body?.action === "probe" && s.hub) {
          s.editing = true;
          try {
            const reply = await s.hub.consult(String(body.agent), "Connection test. Reply with OK.");
            if (!reply.trim()) throw Error("No answer from agent.");
            return sendJson(res,200,s.hub.list());
          } finally { s.editing=false; }
        }
        if (body?.action === "resume") {
          s.resumeHistory(String(body.id));
          return sendJson(res, 200, { ok: true });
        }
        if (body?.action === "save") {
          s.editing = true;
          try {
            const saved=await tools.save(file, body.revision, body.text);
            registry?.invalidate(s);
            return sendJson(res,200,saved);
          }
          finally { s.editing = false; }
        }
      } catch (error) { return sendJson(res, 409, { error: failureMessage(error) }); }
      return sendJson(res, 400, { error: "Unknown workspace command." });
    }
    if (registry?.busy(s) && route !== "/api/interrupt" && route !== "/api/approve") {
      return sendJson(res, 409, { error: "Wait for verification or landing to finish." });
    }

    switch (route) {
      case "/api/prompt": {
        const text = String(body?.text ?? "").trim();
        if (!text) return sendJson(res, 400, { error: "text is required" });
        if (s.isRunning()) return sendJson(res, 409, { error: "A turn is already running" });
        // Answer immediately: the turn's progress is the event stream's job, and
        // holding the request open would stall a client that also needs to POST
        // an approval to let that same turn finish.
        void s.prompt(text).catch(err => log(`turn failed: ${err?.message ?? err}`));
        return sendJson(res, 202, { accepted: true, cursor: s.cursor() });
      }
      case "/api/interrupt":
        if (registry?.busy(s)) return sendJson(res, 409, { error: "Use Pause or Cancel on this task." });
        return sendJson(res, 200, { interrupted: s.interrupt() });
      case "/api/approve": {
        const id = String(body?.id ?? "");
        const decision = String(body?.decision ?? "") as ApprovalDecision;
        if (!APPROVAL_DECISIONS.has(decision)) {
          return sendJson(res, 400, { error: "decision must be allow, always, or deny" });
        }
        const ok = s.approve(id, decision);
        return sendJson(res, ok ? 200 : 404, ok ? { resolved: true } : { error: "No such pending approval" });
      }
      case "/api/context": {
        const action = String(body?.action ?? "");
        const entryId = String(body?.entryId ?? "");
        const apply = { pin: s.pin, unpin: s.unpin, evict: s.evict, restore: s.restore } as const;
        const fn = apply[action as keyof typeof apply];
        if (!fn) return sendJson(res, 400, { error: "action must be pin, unpin, evict, or restore" });
        const ok = fn.call(s, entryId);
        return sendJson(res, ok ? 200 : 404, ok ? { applied: true } : { error: "No such context entry" });
      }
      case "/api/rewind": {
        const hash = String(body?.hash ?? "");
        try {
          await s.rewind(hash);
          registry?.invalidate(s);
          return sendJson(res, 200, { rewound: true });
        } catch (err) {
          return sendJson(res, 409, { error: failureMessage(err) });
        }
      }
      case "/api/mode": {
        const mode = String(body?.mode ?? "") as ApprovalMode;
        if (!APPROVAL_MODES.has(mode)) {
          return sendJson(res, 400, { error: "mode must be suggest, auto-edit, or full-auto" });
        }
        s.setMode(mode);
        return sendJson(res, 200, { mode });
      }
      case "/api/compact":
        try {
          await s.compact();
          return sendJson(res, 200, { compacted: true });
        } catch (err) {
          return sendJson(res, 500, { error: failureMessage(err) });
        }
      case "/api/shell": {
        const command = String(body?.command ?? "").trim();
        if (!command) return sendJson(res, 400, { error: "command is required" });
        if (s.isRunning()) return sendJson(res, 409, { error: "Another operation is running." });
        if (body?.capture === true) return sendJson(res, 200, { output: await s.runShell(command) });
        // Like /api/prompt: answer immediately. The command may raise an
        // approval, and holding the request open would deadlock the client
        // that has to answer it.
        void s.runShell(command).catch(err => log(`shell failed: ${err?.message ?? err}`));
        return sendJson(res, 202, { accepted: true });
      }
      case "/api/mention": {
        const paths = Array.isArray(body?.paths) ? body.paths.map(String) : [];
        if (!paths.length) return sendJson(res, 400, { error: "paths is required" });
        return sendJson(res, 200, await s.mention(paths));
      }
      case "/api/reset":
        if (s.isRunning()) return sendJson(res, 409, { error: "Wait for the current operation." });
        s.reset();
        return sendJson(res, 200, { reset: true });
      default:
        return sendJson(res, 404, { error: "Not found" });
    }
  }

  /**
   * Create, switch, and close sessions. One route with an `action` rather than
   * four: the set is small, and the client already posts JSON everywhere else.
   */
  async function handleRegistry(res: http.ServerResponse, body: any, registry?: SessionRegistry): Promise<void> {
    if (!registry) return sendJson(res, 409, { error: "This workspace is not a git repository, so parallel sessions are unavailable." });

    const action = String(body?.action ?? "");
    switch (action) {
      case "hunk": {
        try {return sendJson(res,200,await registry.revertHunk(String(body.id), String(body.revision),Number(body.index)));}
        catch(error){return sendJson(res,409,{error:failureMessage(error)});}
      }
      case "task": {
        try { return sendJson(res, 200, await registry.task(String(body.control), String(body.id), body)); }
        catch (err) { return sendJson(res, 409, { error: failureMessage(err) }); }
      }
      case "create": {
        const title = String(body?.title ?? "").trim() || "Untitled session";
        try {
          const entry = await registry.create(title);
          // 202 even on a failed start: the entry exists and carries the reason,
          // which is more useful to render than a bare error.
          return sendJson(res, 202, { id: entry.id, status: entry.status, error: entry.error });
        } catch (err) {
          return sendJson(res, 409, { error: failureMessage(err) });
        }
      }
      case "review": {
        const result = await registry.review(String(body?.id ?? ""));
        return "error" in result ? sendJson(res, 404, result) : sendJson(res, 200, result);
      }
      case "verify": {
        if (closing) return sendJson(res,503,{error:"Studio is closing."});
        const result = await registry.verify(String(body?.id ?? ""), String(body?.revision ?? ""));
        return sendJson(res, "error" in result ? 409 : 200, result);
      }
      case "land": {
        const result = await registry.land(String(body?.id ?? ""), {
          revision: String(body?.revision ?? ""),
          ...(body?.target ? { target: String(body.target) } : {}),
          ...(body?.message ? { message: String(body.message) } : {}),
        });
        return sendJson(res, result.ok ? 200 : 409, result);
      }
      case "activate": {
        const ok = registry.setActive(String(body?.id ?? ""));
        return sendJson(res, ok ? 200 : 404, ok ? { active: body.id } : { error: "No such session" });
      }
      case "close": {
        const result = await registry.close(String(body?.id ?? ""), { discardChanges: !!body?.discardChanges });
        return sendJson(res, result.ok ? 200 : 409, result);
      }
      default:
        return sendJson(res, 400, { error: "action must be create, activate, review, verify, land, or close" });
    }
  }

  server.on("connection", socket => {
    if (closing) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, host, () => resolve());
  });

  if(opts.phone || opts.liveReview){
    try{
      if (opts.phone) {
        const {port,origin}=opts.phone;
        const config=phoneConfig(port,origin==="http://127.0.0.1:"+port?undefined:origin);
        companion=await listenPhone(config,opts.staticDir!);
      }
      if (opts.liveReview) {
        const {port,origin}=opts.liveReview;
        const config=companionConfig("review",port,origin==="http://127.0.0.1:"+port?undefined:origin);
        reviewer=await listenReview(config,opts.staticDir!);
      }
    }catch(error){
      await companion?.close();
      closing=true;
      server.close();server.closeAllConnections();
      throw error;
    }
  }
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (opts.port ?? 0);
  const url = `http://${host}:${port}${token ? `/#token=${token}` : "/"}`;
  log(`Trace listening on http://${host}:${port}`);

  return {
    url,
    port,
    token,
    server,
    close: async () => {
      closing = true;
      await reviewer?.close();
      // Review requests hold an HTTP response open during shell checks.
      // Cancel them before waiting for HTTP to drain.
      await Promise.all(projects.map(({registry}) => registry?.stopManualChecks?.()));
      if(companion)await companion.close();
      for (const access of observers.values()) access.close();
      transfers.close();
      launch?.controller.abort(Error("Studio is closing."));
      await launch?.done.catch(()=>{});
      await devServer.stop().catch(()=>{});
      // A captured command may still be waiting for a browser approval.
      for (const {session,registry} of projects) {
        session.terminal?.close();
        session.interrupt();
        for (const entry of registry?.list() ?? []) {
          registry?.get(entry.id)?.terminal?.close();
          registry?.get(entry.id)?.interrupt();
        }
      }
      // Open SSE responses keep the server alive forever otherwise.
      for (const res of openStreams) { try { res.end(); } catch {} }
      openStreams.clear();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        const draining = new Set([...active.values()].filter(req => req.complete).map(req => req.socket));
        for (const socket of sockets) if (!draining.has(socket)) socket.destroy();
      });
    },
  };
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function authorized(req: http.IncomingMessage, url: URL, token: string): boolean {
  if (!token) return true;
  const header = req.headers.authorization;
  if (header === `Bearer ${token}`) return true;
  return url.searchParams.get("token") === token;
}

export function writeEvent(res: http.ServerResponse, env: TraceEnvelope): void {
  try {
    // `id:` lets a browser EventSource resume via Last-Event-ID; `since` covers
    // clients that reconnect deliberately.
    res.write(`id: ${env.seq}\nevent: trace\ndata: ${JSON.stringify(env)}\n\n`);
  } catch {}
}

/** The single-session shape, so a client can render one switcher either way. */
function soloSummary(session: TraceSession) {
  const meta = session.meta();
  return {
    id: meta.id,
    title: meta.title || "Session",
    status: "ready" as const,
    workspace: meta.workspace,
    createdAt: meta.startedAt,
    changedFiles: 0,
    running: session.isRunning(),
    ...(session.getPhase() === "awaiting-approval" ? { needsApproval: true } : {}),
    attention: session.attentionStamp?.(),
    turn: meta.turn,
    active: true,
  };
}

/**
 * What a client is told about a failure: an Error's message and nothing else.
 * Never the stack, and never a thrown non-Error, which can carry anything.
 */
function failureMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected error";
}

function sendMethodNotAllowed(res: http.ServerResponse): void {
  res.setHeader("Allow", "POST");
  sendJson(res, 405, { error: "Method not allowed" });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    // The API drives file edits and shell commands; nothing should cache it.
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("Body too large");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * Serve the Studio bundle, falling back to index.html so client-side routes
 * resolve. Paths are resolved and then checked against the root, so a crafted
 * `../` cannot read outside the asset directory.
 */
function serveStatic(res: http.ServerResponse, root: string, route: string, ifNoneMatch?: string): void {
  const rel = route === "/" ? "index.html" : route.replace(/^\/+/, "");
  const resolved = path.resolve(root, rel);
  const withinRoot = resolved === path.resolve(root) || resolved.startsWith(path.resolve(root) + path.sep);
  const target = withinRoot && isFile(resolved) ? resolved : path.resolve(root, "index.html");

  if (!isFile(target)) {
    return sendJson(res, 404, { error: "Studio assets are not built. Run `npm run build:studio`." });
  }
  const ext = path.extname(target).toLowerCase();
  try {
    const stat = fs.statSync(target);
    // Revalidate every load. The bundle filename is stable across releases, so
    // any positive max-age lets an upgraded `oce` serve a new API to a Studio
    // the browser cached from the previous version — a mismatch that presents
    // as baffling missing data rather than as an error. An ETag keeps the cost
    // of that correctness at one 304 on localhost.
    const etag = `W/"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;
    if (ifNoneMatch === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
      res.end();
      return;
    }
    const body = fs.readFileSync(target);
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      "Content-Length": body.length,
      ETag: etag,
      // The token lives in the URL fragment; never let the shell be stored.
      "Cache-Control": ext === ".html" ? "no-store" : "no-cache",
    });
    res.end(body);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}
