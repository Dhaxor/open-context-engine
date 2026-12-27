import { expect, test, vi } from "vitest";
import { parse as parseGraphql } from "graphql/language";
import { ParserPool } from "../core/ast-graph-shared";
import { computeBlobName } from "../core/utils";
import { WorkspaceTools } from "./intelligence";
import { routeReferences, serviceMap } from "./service-map";
function workspace(data: Record<string, string>) {
  const hashes = new Map(Object.entries(data).map(([file, text]) => [file, computeBlobName(file, text)]));
  const tools = new WorkspaceTools(
    {
      getIndexedPaths: () => Object.keys(data),
      getPolicy: () => ({ ignore: ["private/**"] }),
      getStore: () => ({ getFileHashes: () => hashes }),
    } as any,
    {} as any,
    "",
  );
  tools.document = (file) => ({
    text: data[file],
    revision: "revision-" + data[file].length,
    path: file,
    editable: false,
  });
  return { tools, hashes };
}
const schema = (name: string) => ({
  content: { "application/json": { schema: { $ref: "#/components/schemas/" + name } } },
});
const spec = JSON.stringify({
  openapi: "3.1.0",
  components: { schemas: { Job: {}, CreateJob: {} } },
  paths: {
    "/jobs": {
      post: {
        operationId: "queueJob",
        requestBody: schema("CreateJob"),
        responses: { "201": schema("Job"), "400": {} },
      },
    },
    "/jobs/{id}": { get: { operationId: "readJob", responses: { "200": schema("Missing") } } },
  },
});
test("matches literal HTTP calls across projects with OpenAPI request and response types", async () => {
  const client = workspace({ "api.ts": 'fetch("/jobs?filter=demo", {method:"post"}); axios.get("/jobs");' });
  const api = workspace({
    "server.ts": 'router.post("/jobs", create);\napp.get("/jobs/:job",read);',
    "openapi.json": spec,
  });
  const result = await serviceMap([
    { tools: client.tools, index: 0 },
    { tools: api.tools, index: 1 },
  ]);
  expect(result).toMatchObject({ stale: 0, scanned: 3, skipped: 0 });
  expect(result.endpoints).toHaveLength(3);
  const [post, read] = result.endpoints;
  expect(post).toMatchObject({ method: "POST", route: "/jobs", roles: 3, ambiguous: false });
  expect(post.sites.find((s) => s.role === "contract")).toMatchObject({
    operation: "queueJob",
    input: "CreateJob",
    output: "Job",
    codes: ["201", "400"],
  });
  expect(read.route).toBe("/jobs/{id}");
  expect(read.sites.find((s) => s.role === "contract")?.output).toBeUndefined();
  expect(read.sites.find((s) => s.role === "handler")).toMatchObject({ project: 1, line: 2 });
  expect(JSON.stringify(result)).not.toContain("filter=demo");
});
test("does not invent endpoints from comments, dynamic methods, external URLs or arbitrary object calls", async () => {
  const pool = new ParserPool();
  try {
    const code = [
      '// app.get("/comment",handler)',
      "const msg='fetch(\"/string\")';",
      "fetch(endpoint);",
      'fetch("/unknown", options);',
      'fetch("/spread",{...opts});',
      'fetch("/foo",{method: verb});',
      'fetch("https://example.test/key");',
      'fetch("//host/foo");',
      'app.get("/setting");',
      'store.get("/value");',
      'fetch("/a/../b");',
      'fetch("/jobs");',
    ].join("\n");
    expect(await routeReferences(pool, "web.ts", code)).toEqual([
      { role: "client", method: "GET", route: "/jobs", line: 12 },
    ]);
    const py = '@app.get("/jobs/{id}")\ndef job(id):\n    return httpx.post("/internal")\n';
    expect(await routeReferences(pool, "app.py", py)).toEqual([
      { role: "handler", method: "GET", route: "/jobs/{id}", line: 1 },
      { role: "client", method: "POST", route: "/internal", line: 3 },
    ]);
  } finally {
    pool.disposeAll();
  }
});
test("keeps duplicate handlers ambiguous and exposes stale and skipped counts", async () => {
  const files = {
    "a.js": 'app.get("/v",a)',
    "b.js": 'app.get("/v",b)',
    "private/secret.js": 'app.get("/hidden",h)',
    "old.ts": "fetch('/v')",
    "openapi.json": "{",
  };
  const { tools, hashes } = workspace(files);
  files["old.ts"] = "fetch('/changed')";
  const result = await serviceMap([{ tools, index: 0 }]);
  expect(result).toMatchObject({ skipped: 1, stale: 1, scanned: 2 });
  expect(result.endpoints).toHaveLength(1);
  expect(result.endpoints[0].ambiguous).toBe(true);
  const [site] = result.endpoints[0].sites;
  expect(tools.serviceLocation(site.file, site.line, site.revision)).toEqual({ line: 1 });
  expect(() => tools.serviceLocation(site.file, -1, site.revision)).toThrow(/line/);
  files["a.js"] = "app.post('/different',a)";
  expect(() => tools.serviceLocation(site.file, site.line, site.revision)).toThrow(/changed/);
  hashes.set("a.js", computeBlobName("a.js", files["a.js"]));
  expect(() => tools.serviceLocation(site.file, site.line, site.revision)).toThrow(/changed/);
});
test("pairs GraphQL operations, schemas and resolvers across projects by exact operation kind and field", async () => {
  const client = workspace({
    "jobs.ts": 'const query = gql`mutation SendJob {\n  alias: submit(secret:"confidential") { id }\n}`;',
    "read.gql": "query Read { submit { nested } }",
    "dynamic.ts": "const job = gql`query Q { ${variable} }`; // gql`query Hidden { hidden }`",
  });
  const api = workspace({
    "schema.graphql":
      'type Query { submit: Job }\nextend type Mutation {\n submit(input: JobInput!, note: String = "private"): [Job!]!\n}',
    "resolvers.ts":
      "export const resolvers = {Mutation: {\n submit: (root, args) => jobs.submit(args) }, Query: {submit() {return jobs.list()}}};",
  });
  const report = await serviceMap(
    [
      { tools: client.tools, index: 0 },
      { tools: api.tools, index: 1 },
    ],
    undefined,
    "graphql",
  );
  expect(report.skipped).toBe(0);
  expect(report.endpoints).toHaveLength(2);
  const [write, read] = report.endpoints;
  expect(write).toMatchObject({ route: "submit", method: "Mutation", roles: 3, ambiguous: false });
  expect(read).toMatchObject({ route: "submit", method: "Query", roles: 3, ambiguous: false });
  expect(write.sites.find((s) => s.role === "client")).toMatchObject({
    operation: "SendJob",
    line: 2,
    project: 0,
  });
  expect(write.sites.find((s) => s.role === "contract")).toMatchObject({
    input: "JobInput!, String",
    output: "[Job!]!",
    line: 3,
    project: 1,
  });
  expect(write.sites.find((s) => s.role === "handler")).toMatchObject({ line: 2, project: 1 });
  expect(JSON.stringify(report)).not.toMatch(/confidential|private|nested|alias|secret/);
});
test("labels duplicate GraphQL fields and skips broken, oversized, stale, ignored and dynamic sources", async () => {
  const data = {
    "first.graphql": "type Subscription { updates: Event! }",
    "second.ts": "const typeDefs = `type Subscription { updates: Event! }`",
    "third.js": "graphql(`subscription Live { updates { id } }`)",
    "stale.gql": "query {old}",
    "bad.gql": "query {",
    "large.gql": "query {" + "field ".repeat(22000) + "}",
    "private/map.graphql": "type Query { excluded: Int }",
  };
  const { tools } = workspace(data);
  data["stale.gql"] = "query {new}";
  const report = await serviceMap([{ tools, index: 0 }], undefined, "graphql");
  expect(report).toMatchObject({
    skipped: 2,
    stale: 1,
    endpoints: [{ route: "updates", method: "Subscription", roles: 2, ambiguous: true }],
  });
  expect(report.endpoints).toHaveLength(1);
});
test("caps per-file matches and honours cancellation", async () => {
  const { tools } = workspace({ "a.ts": 'fetch("/v");\n'.repeat(105) });
  const result = await serviceMap([{ tools, index: 0 }]);
  expect(result.endpoints[0].sites.length).toBe(100);
  expect(result.skipped).toEqual(1);
  await expect(serviceMap([{ tools, index: 0 }], AbortSignal.abort())).rejects.toThrow();
});

const rpcSchema = [
  'syntax = "proto3";',
  "package jobs.v1;",
  'import "other.proto";',
  'option java_package = "rpc Secret(Fake) returns (Leak);";',
  "service Jobs {",
  "  // rpc Ignore(Private) returns (Result);",
  "  rpc Watch (WatchRequest) returns (stream .jobs.v1.Event) {",
  "    option deprecated = true;",
  "  }",
  "  rpc Submit (NewJob) returns (Job);",
  "}",
  "service Logs { rpc Watch (stream Chunk) returns (stream Event); }",
].join("\n");
test("gRPC contracts use exact service paths, line anchors and streaming shapes without following imports", async () => {
  const client = workspace({
    "client.ts": 'client.makeServerStreamRequest("/jobs.v1.Jobs/Watch", encode, decode, args);',
    "stub.py": 'watch = channel.unary_stream("/jobs.v1.Jobs/Watch", request_serializer=secret)\n',
    "other.py": 'channel.unary_unary("/jobs.v2.Jobs/Watch")',
  });
  const api = workspace({
    "jobs.proto": rpcSchema,
    "jobs_pb2_grpc.py": [
      "def add_JobsServicer_to_server(servicer, server):",
      "    rpc_method_handlers = {",
      '        "Watch": grpc.unary_stream_rpc_method_handler(servicer.Watch),',
      "    }",
      "    generic_handler = grpc.method_handlers_generic_handler(",
      "        'jobs.v1.Jobs', rpc_method_handlers)",
      "    server.add_generic_rpc_handlers((generic_handler,))",
    ].join("\n"),
  });
  const report = await serviceMap(
    [
      { tools: client.tools, index: 0 },
      { tools: api.tools, index: 1 },
    ],
    undefined,
    "grpc",
  );
  expect(report).toMatchObject({ scanned: 5, stale: 0, skipped: 0 });
  const [watch] = report.endpoints;
  expect(watch).toMatchObject({
    method: "RPC",
    route: "/jobs.v1.Jobs/Watch",
    roles: 3,
    ambiguous: false,
    mismatch: false,
  });
  expect(watch.sites).toHaveLength(4);
  expect(watch.sites.find((site) => site.role === "contract")).toMatchObject({
    project: 1,
    line: 7,
    input: "WatchRequest",
    output: ".jobs.v1.Event",
    operation: "Server streaming",
  });
  expect(watch.sites.find((site) => site.role === "handler")?.line).toBe(3);
  expect(report.endpoints).toHaveLength(4);
  expect(report.endpoints.find((e) => e.route === "/jobs.v1.Logs/Watch")?.sites[0].operation).toBe(
    "Bidirectional streaming",
  );
  expect(JSON.stringify(report)).not.toMatch(/private|secret|ignore|other\.proto/i);
});
test("gRPC marks duplicate owners and stream disagreements, skips stale, oversized, malformed and excluded sources", async () => {
  const data = {
    "a.proto": rpcSchema,
    "b.proto": rpcSchema,
    "bad.proto": "service Bad { rpc Oops (",
    "stale.proto": rpcSchema,
    "big.proto": " ".repeat(131073),
    "private/other.proto": "service Relay {rpc Send(A) returns (B);}",
    "client.ts": 'client.makeClientStreamRequest("/jobs.v1.Jobs/Watch", serialize, deserialize, callback);',
    "server.py":
      'server.add_registered_method_handlers("jobs.v1.Jobs", {"Watch": grpc.unary_stream_rpc_method_handler(servicer.Watch)})',
  };
  const { tools } = workspace(data);
  data["stale.proto"] += "\n";
  const result = await serviceMap([{ tools, index: 0 }], undefined, "grpc");
  expect(result).toMatchObject({ skipped: 2, stale: 1 });
  expect(result.endpoints[0]).toMatchObject({ roles: 3, ambiguous: true, mismatch: true });
  expect(result.endpoints[0].sites).toHaveLength(4);
  expect(result.endpoints).toHaveLength(3);
  await expect(serviceMap([{ tools, index: 0 }], AbortSignal.abort(), "grpc")).rejects.toThrow();
});
test("gRPC skips comments, dynamic expressions, ambiguous dictionaries and unrelated calls", async () => {
  const { tools } = workspace({
    "api.js":
      '// x.makeUnaryRequest("/x.Y/Z")\nclient.makeUnaryRequest(prefix+"/x.Y/Z");client.makeUnaryRequest("/x.Y/Z?token=x");client.send("/x.Y/Z");',
    "api.py": [
      "channel.unary_stream(f'/test.Jobs/{method}')",
      "stub = channel.unary_unary('/x.Y/' 'Foo')",
      'server.add_registered_method_handlers("x.Y", {"Foo": grpc.unary_unary_rpc_method_handler(fn), **extra})',
      'grpc.method_handlers_generic_handler("x.Y", {"Foo": grpc.unary_unary_rpc_method_handler(fn), "Foo": grpc.unary_stream_rpc_method_handler(fn)})',
    ].join("\n"),
  });
  expect((await serviceMap([{ tools, index: 0 }], undefined, "grpc")).endpoints).toEqual([]);
});
const sdkImports = [
  'import { APIResource } from "../core/resource";',
  'import { path } from "../internal/utils/path";',
].join("\n");

test("links generated SDK method definitions by segment and preserves the original source location", async () => {
  const client = workspace({
    "jobs.ts": [
      sdkImports,
      "export class Jobs extends APIResource {",
      "  remove(orgID: string, job: string){",
      "    return this._client",
      "      .delete<boolean>(path`/orgs/${orgID}/jobs/${job}?token=hidden`, {headers: secret});",
      "  }",
      "  list(){return this._client.getAPIList('/jobs', CursorPage);}",
      "}",
    ].join("\n"),
  });
  const backend = workspace({
    "routes.ts": 'router.delete("/orgs/:org/jobs/:id", remove);',
    "openapi.json": JSON.stringify({
      openapi: "3.1.0",
      paths: { "/orgs/{organization}/jobs/{id}": { delete: { operationId: "deleteJob" } } },
    }),
  });
  const report = await serviceMap([
    { tools: client.tools, index: 0 },
    { tools: backend.tools, index: 1 },
  ]);
  expect(report.endpoints).toHaveLength(2);
  const [del, list] = report.endpoints;
  expect(del).toMatchObject({
    roles: 3,
    route: "/orgs/{organization}/jobs/{id}",
    method: "DELETE",
    ambiguous: false,
  });
  expect(del.sites[0]).toMatchObject({
    role: "client",
    project: 0,
    route: "/orgs/{orgID}/jobs/{job}",
    operation: "Jobs.remove",
    line: 5,
  });
  expect(client.tools.serviceLocation("jobs.ts", 5, del.sites[0].revision)).toEqual({ line: 5 });
  expect(list.sites[0]).toMatchObject({ method: "GET", operation: "Jobs.list", route: "/jobs" });
  expect(JSON.stringify(report)).not.toMatch(/hidden|token|headers|secret/);
});

test("ignores unknown transports, shadowed tags, dynamic segments and remote SDK calls", async () => {
  const invalid = [
    "a() {return this._client.get(`/jobs/${id}`);}",
    "b() {return this._client.get(path`/jobs/${id.value}`);}",
    "c() {return this._client.get(path`/jobs/${id}.json`);}",
    "d() {return this._client.get(path`/jobs?token=${id}`);}",
    "e() {return this._client.get(path`//external/${id}`);}",
    "f() {return this._client.get('https://external/jobs');}",
    "g(path) {return this._client.get(path`/jobs/${id}`);}",
    "h() {const path=other;return this._client.get(path`/jobs/${id}`);}",
    "i() {function nested(){return this._client.get('/jobs');}}",
    "static j() {return this._client.get('/jobs')}",
    "k() {return this._client.get(other`/jobs/${id}`);}",
    "l() {return this._client.get(path`/jobs/../${id}`);}",
    "m() {return this._client.get(path`/jobs/${go()}`);}",
    "n() {return this._client.get(path`/jobs/${id}${value}`);}",
  ].join("\n");
  const proper = "class Jobs extends APIResource {get(){return this._client.get(path`/jobs/${id}`);}}";
  const { tools } = workspace({
    "sdk.ts": sdkImports + "\nexport class Jobs extends APIResource {" + invalid + "}",
    "other.ts": sdkImports + "\nclass Jobs extends Cache {get(){return this._client.get('/jobs');}}",
    "fake.ts": "/* " + sdkImports + " */\n" + proper,
    "barrel.ts": sdkImports.replace("../core/resource", "external") + "\n" + proper,
    "tag.ts": sdkImports.replace("../internal/utils/path", "unknown") + "\n" + proper,
    "type.ts": sdkImports.replace("import { APIResource", "import type { APIResource") + "\n" + proper,
  });
  const result = await serviceMap([{ tools, index: 0 }]);
  expect(result.skipped).toBe(0);
  expect(result.endpoints).toEqual([]);
});

test("widening preserves project boundaries, refresh checks and scan cancellation", async () => {
  const files = Object.fromEntries(
    Array.from({ length: 260 }, (_, i) => ["z" + String(i).padStart(3, "0") + ".ts", "// indexed"]),
  );
  files["z259.ts"] = 'fetch("/late");';
  files["private/secret.ts"] = 'fetch("/hidden");';
  const late = workspace(files);
  const sources = [
    { tools: late.tools, index: 0 },
    { tools: workspace({ "server.ts": 'router.get("/late", handle);' }).tools, index: 1 },
  ];
  const limited = await serviceMap(sources);
  expect(limited).toMatchObject({
    wide: false,
    scanned: 257,
    skipped: 4,
    reached: ["files"],
    endpoints: [{ roles: 1 }],
  });
  const full = await serviceMap(sources, undefined, "http", true);
  expect(full).toMatchObject({
    wide: true,
    scanned: 261,
    skipped: 0,
    reached: [],
    endpoints: [{ route: "/late", roles: 2 }],
  });
  files["z259.ts"] += "// changed";
  const stale = await serviceMap(sources, undefined, "http", true);
  expect(stale).toMatchObject({ stale: 1, endpoints: [{ roles: 1 }] });
  const controller = new AbortController();
  controller.abort();
  await expect(serviceMap(sources, controller.signal, "http", true)).rejects.toThrow(/abort/i);
});

test("distinguishes a project limit from a per-file cap that wider scans cannot resolve", async () => {
  const many = (i: number, n: number) =>
    Array.from({ length: n }, (_, j) => 'fetch("/v' + i + "/" + j + '");').join("\n");
  const sources = [
    {
      tools: workspace(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i + ".ts", many(i, 100)])))
        .tools,
      index: 0,
    },
  ];
  const wide = await serviceMap(sources, undefined, "http", true);
  expect(wide.reached).toEqual(["sites"]);
  expect(wide.endpoints).toHaveLength(1000);
  const large = await serviceMap([{ tools: workspace({ "file.ts": many(0, 101) }).tools, index: 0 }]);
  expect(large).toMatchObject({ reached: [], skipped: 1 });
  expect(large.endpoints).toHaveLength(100);
});
const storedDocument = JSON.stringify(
  {
    kind: "Document",
    definitions: [
      {
        kind: "OperationDefinition",
        operation: "mutation",
        name: { kind: "Name", value: "Dispatch" },
        variableDefinitions: [{ name: "sensitive", defaultValue: "private" }],
        selectionSet: {
          kind: "SelectionSet",
          selections: [
            {
              kind: "Field",
              name: { kind: "Name", value: "enqueue" },
              alias: { kind: "Name", value: "alias" },
              arguments: [{ name: "secret", value: "sensitive" }],
              selectionSet: {
                kind: "SelectionSet",
                selections: [{ kind: "Field", name: { kind: "Name", value: "nested" } }],
              },
            },
            { kind: "Field", name: { kind: "Name", value: "__typename" } },
            { kind: "FragmentSpread", name: { kind: "Name", value: "Hidden" } },
          ],
        },
      },
      {
        kind: "FragmentDefinition",
        selectionSet: {
          kind: "SelectionSet",
          selections: [{ kind: "Field", name: { kind: "Name", value: "hidden" } }],
        },
      },
    ],
  },
  null,
  2,
);

test("generated GraphQL documents keep only direct fields, exact source lines and searchable bindings", async () => {
  const ts =
    "export const DispatchDocument = " + storedDocument + " as unknown as TypedDocumentNode<Output, Input>;";
  const js = "exports.OtherDocument = void 0;\nexports.OtherDocument = " + storedDocument + ";";
  const { tools } = workspace({ "types.ts": ts, "doc.js": js, "schema.gql": "type Mutation {enqueue: Job}" });
  const report = await serviceMap([{ tools, index: 0 }], undefined, "graphql");
  expect(report.endpoints).toHaveLength(1);
  expect(report.endpoints[0]).toMatchObject({
    method: "Mutation",
    route: "enqueue",
    roles: 2,
    ambiguous: false,
  });
  const clients = report.endpoints[0].sites.filter((s) => s.role === "client");
  expect(clients).toHaveLength(2);
  for (const site of clients) {
    const actual = site.file === "types.ts" ? ts : js;
    expect(site.symbol).toBe(site.file === "types.ts" ? "DispatchDocument" : "OtherDocument");
    expect(site.operation).toBe("Dispatch");
    const { line } = tools.serviceLocation(site.file, site.line, site.revision);
    expect(actual.split("\n")[line - 1]).toContain('"enqueue"');
  }
  expect(JSON.stringify(report)).not.toMatch(/nested|alias|private|secret|sensitive|hidden|__typename/i);
});

test("generated GraphQL skips dynamic fields, reassignments, local lookalikes and duplicate properties", async () => {
  const data = {
    "spread.js":
      "const DocumentA = " + storedDocument.replace('"kind": "Document"', '...dynamic, "kind":"Document"'),
    "computed.js": "const DocumentB = " + storedDocument.replace('"value": "enqueue"', '[k]: "enqueue"'),
    "duplicate.js":
      "const DocumentC = " +
      storedDocument.replace('"value": "enqueue"', 'value: "untrusted", "value":"enqueue"'),
    "getter.js":
      "const DocumentD = " + storedDocument.replace('"value": "enqueue"', 'get value(){return "wrong"}'),
    "local.js": "function helper(){const DocumentE = " + storedDocument + ";}",
    "mutable.js": "let DocumentF = " + storedDocument + "; DocumentF.definitions=others;",
    "overwrite.js": "exports.DocumentG = " + storedDocument + "; exports.DocumentG = void 0;",
    "stale.js": "const DocumentH = " + storedDocument,
    "private/data.ts": "const HiddenDoc = " + storedDocument,
  };
  const { tools } = workspace(data);
  data["stale.js"] += " // changed";
  const report = await serviceMap([{ tools, index: 0 }], undefined, "graphql");
  expect(report).toMatchObject({ stale: 1, skipped: 0, endpoints: [] });
});

const generatedRpc = [
  'var grpc = require("@grpc/grpc-js");',
  "var JobsService = exports.JobsService = {",
  "  watch: {",
  '    path: "/jobs.v1.Jobs/Watch",',
  "    requestStream: false, responseStream: true,",
  "    requestSerialize: writeJob, responseDeserialize: readJob,",
  "  },",
  "};",
  "exports.JobsClient = grpc.makeGenericClientConstructor(JobsService);",
].join("\n");
test("generated stubs pair with protobuf and registration even across projects, and expose mismatches", async () => {
  const src = workspace({ "rpc.cjs": generatedRpc });
  const server = workspace({
    "jobs.proto": rpcSchema,
    "server.py":
      'server.add_registered_method_handlers("jobs.v1.Jobs", {"Watch": grpc.unary_stream_rpc_method_handler(watch)})',
  });
  const report = await serviceMap(
    [
      { tools: src.tools, index: 0 },
      { tools: server.tools, index: 1 },
    ],
    undefined,
    "grpc",
  );
  const watch = report.endpoints[0];
  expect(watch).toMatchObject({ roles: 3, route: "/jobs.v1.Jobs/Watch", mismatch: false });
  expect(watch.sites[0]).toMatchObject({
    symbol: "JobsClient.watch",
    role: "client",
    line: 4,
    operation: "Server streaming",
  });
  for (const [req, res, operation] of [
    [false, false, "Unary"],
    [true, false, "Client streaming"],
    [true, true, "Bidirectional streaming"],
  ] as const) {
    const { tools } = workspace({
      "jobs.proto": rpcSchema,
      "stub.js": generatedRpc
        .replace("requestStream: false", "requestStream: " + req)
        .replace("responseStream: true", "responseStream: " + res),
    });
    const result = await serviceMap([{ tools, index: 0 }], undefined, "grpc");
    const ep = result.endpoints.find((e) => e.route === watch.route);
    expect(ep?.mismatch).toBe(true);
    expect(ep?.sites.find((s) => s.role === "client")?.operation).toBe(operation);
  }
});

test("a gRPC path in a plain object is insufficient, and ambiguous or changed service bindings are omitted", async () => {
  const snippets = [
    generatedRpc.split("\n").slice(0, -1).join("\n"),
    generatedRpc.replace("@grpc/grpc-js", "other"),
    generatedRpc.replace("grpc.makeGenericClientConstructor", "other.makeGenericClientConstructor"),
    generatedRpc.replace("var JobsService = ", ""),
    generatedRpc.replace("path:", "path: '/other/Route',path:"),
    generatedRpc.replace("  watch:", "  ...unknown, watch:"),
    generatedRpc.replace("responseStream: true", "responseStream: enabled"),
    generatedRpc.replace("requestSerialize", "unknown"),
    generatedRpc.replace("watch:", "[watch]:"),
    generatedRpc.replace("/Watch", "/Watch?token=secret"),
    generatedRpc.replace("exports.JobsClient", "JobsService = other; exports.JobsClient"),
    generatedRpc.replace("exports.JobsClient", "exports.JobsService.watch.path = next; exports.JobsClient"),
    generatedRpc.replace("(JobsService)", "(getService())"),
  ];
  const { tools } = workspace(Object.fromEntries(snippets.map((code, i) => [i + ".js", code])));
  expect(await serviceMap([{ tools, index: 0 }], undefined, "grpc")).toMatchObject({
    skipped: 0,
    endpoints: [],
  });
});
test("tracks each hop of a shared root selection with aliases and keeps private values out", async () => {
  const data = {
    "pages/a.graphql":
      '# import Summary from "../shared/summary.gql"\nquery Home {\n ...Summary\n ...Summary\n}',
    "shared/summary.gql": '#import "details.graphql"\nfragment Summary on Query {\n ...Details\n}',
    "shared/details.graphql":
      'fragment Details on Query {\n ... on Query {\n  localName: invoice(secret:"do not show") { nested ...Nested }\n }\n}\nfragment Nested on Invoice { never }',
    "other.graphql": "fragment Details on Query { unrelated }",
  };
  const { tools } = workspace(data);
  const api = workspace({
    "types.gql": "type Query { invoice: Invoice }",
    "server.ts": "const resolvers = { Query: { invoice() {} } };",
  });
  const result = await serviceMap(
    [
      { index: 1, tools },
      { index: 2, tools: api.tools },
    ],
    undefined,
    "graphql",
  );
  expect(result).toMatchObject({ skipped: 0, stale: 0, fragmentGaps: 0 });
  expect(result.endpoints).toHaveLength(1);
  const endpoint = result.endpoints[0];
  expect(endpoint).toMatchObject({ method: "Query", route: "invoice", roles: 3 });
  const clients = endpoint.sites.filter((s) => s.role === "client");
  expect(clients).toHaveLength(1);
  const site = clients[0];
  expect(site).toMatchObject({
    operation: "Home",
    project: 1,
    file: "shared/details.graphql",
    line: 3,
    via: [
      { file: "pages/a.graphql", line: 3, fragment: "Summary" },
      { file: "shared/summary.gql", line: 3, fragment: "Details" },
      { file: "shared/details.graphql", line: 2 },
    ],
  });
  for (const loc of [...site.via!, site])
    expect(tools.serviceLocation(loc.file, loc.line, loc.revision)).toEqual({ line: loc.line });
  data["shared/summary.gql"] += " ";
  expect(() => tools.serviceLocation(site.via![1].file, 3, site.via![1].revision)).toThrow(
    /evidence changed/,
  );
  expect(JSON.stringify(result)).not.toMatch(/do not show|secret|nested|never|localName|unrelated/i);
});

test("templates and generated selections keep document scope, root kind, binding and exact lines", async () => {
  const doc = "mutation Pay { ...Common } fragment Common on Mutation { ... @defer { pay { nested } } }";
  const raw = JSON.stringify(parseGraphql(doc, { noLocation: true }), null, 2);
  const sources = {
    "events.ts":
      "const a=gql`subscription Watch { ...Common }\n fragment Common on Subscription { changes }`;\nconst b=graphql(`query Items { ...Common }\nfragment Common on Query { items }`);",
    "pay.generated.ts": "export const PayDocument=" + raw + " as const;",
    "invalid.ts": "const OtherDocument=" + raw.replace('"NamedType"', '"Unknown"') + ";",
    "comment.ts": "// gql`query Leak { ...Common } fragment Common on Query { wrong }`",
  };
  const { tools } = workspace(sources);
  const result = await serviceMap([{ index: 3, tools }], undefined, "graphql");
  expect(result.endpoints.map((e) => e.route)).toEqual(["changes", "items", "pay"]);
  expect(result.endpoints[0].sites[0]).toMatchObject({ method: "Subscription", operation: "Watch", line: 2 });
  expect(result.endpoints[1].sites[0]).toMatchObject({ method: "Query", operation: "Items", line: 4 });
  const paid = result.endpoints[2].sites;
  expect(paid).toHaveLength(1);
  expect(paid[0]).toMatchObject({
    method: "Mutation",
    operation: "Pay",
    symbol: "PayDocument",
    file: "pay.generated.ts",
  });
  expect(paid[0].via).toHaveLength(2);
  expect(raw.split("\n")[paid[0].line - 1]).toContain('"pay"');
  expect(raw.split("\n")[paid[0].via![0].line - 1]).toContain('"Common"');
});

test("unresolved, cyclic, inaccessible or ambiguous spreads never borrow evidence by name", async () => {
  const data = {
    "ambiguous.gql": '#import "a.gql"\n#import "b.gql"\nquery A { ...Same }',
    "a.gql": "fragment Same on Query { wrongA }",
    "b.gql": "fragment Same on Query { wrongB }",
    "duplicate.gql": "query B { ...Same } fragment Same on Query { wrong } fragment Same on Query { wrong2 }",
    "scope.gql": "query C { ...Same }",
    "cycle.gql": "query D { valid ...A } fragment A on Query { ...B } fragment B on Query { ...A }",
    "stale.gql": "fragment Same on Query { old }",
    "changed.gql": '#import "stale.gql"\nquery E { ...Same }',
    "private/excluded.gql": "fragment Same on Query { excluded }",
    "ignored.gql": '#import "private/excluded.gql"\nquery F { ...Same }',
    "escape.gql": '#import "../secret.gql"\nquery G { ...Same }',
    "types.gql": "mutation H { ...Same ... on Query { hidden } } fragment Same on Query { mismatch }",
    "cross.gql": '#import "./outside.gql"\nquery I { ...Same }',
    "only.gql": '#import Other from "./b.gql"\nquery J { ...Same }',
  };
  const { tools } = workspace(data);
  const read = vi.spyOn(tools, "document");
  data["stale.gql"] += " ";
  const other = workspace({ "outside.gql": "fragment Same on Query { external }" });
  const result = await serviceMap(
    [
      { tools, index: 0 },
      { tools: other.tools, index: 1 },
    ],
    undefined,
    "graphql",
  );
  expect(result).toMatchObject({ fragmentGaps: 10, stale: 1, skipped: 0 });
  expect(result.endpoints.map((e) => e.route)).toEqual(["valid"]);
  expect(read.mock.calls.every(([file]) => Object.hasOwn(data, file) && !file.startsWith("private/"))).toBe(
    true,
  );
  expect(JSON.stringify(result)).not.toMatch(/secret|excluded|wrong|external|mismatchField|hidden/);
});

test("a shared declaration cannot bypass source limits and duplicate spread trees stay bounded", async () => {
  const fields = Array.from({ length: 110 }, (_, i) => "f" + i).join(" ");
  const chain = Array.from(
    { length: 20 },
    (_, i) => "fragment L" + i + " on Query { ...L" + (i + 1) + " ...L" + (i + 1) + " }",
  ).join("\n");
  const { tools } = workspace({
    "read.graphql": '#import "./list.gql"\nquery A { ...List }',
    "list.gql": "fragment List on Query { " + fields + " }",
    "depth.gql": "query B { ok ...L0 }\n" + chain + " fragment L20 on Query { tooDeep }",
  });
  const report = await serviceMap([{ tools, index: 1 }], undefined, "graphql");
  expect(report).toMatchObject({ fragmentGaps: 1, skipped: 1 });
  expect(report.endpoints).toHaveLength(101);
  expect(report.endpoints.some((e) => e.route === "tooDeep")).toBe(false);
});
