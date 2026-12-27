// Fixed, hand-reviewed locations in upstream examples. Only the hash-checked
// source text goes into the temporary index. No example code runs.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { OpenContext } = require("../dist/core/context");
const { WorkspaceTools } = require("../dist/trace/intelligence");
const { serviceMap } = require("../dist/trace/service-map");
const examples = [
  {
    source: "pallets/flask/3.1.2/examples/tutorial/flaskr",
    files: {
      "auth.py": "a5ed5eaa05c6f6ee3e5bdb07b9e657a6e9320a115a68fd74b1cb4ac646680167",
      "blog.py": "c49c5f6e3db32d74bfac13633fd328ec904cb7159d76ca78f6956432076c1fd7",
    },
    routes: [
      "auth.py:46 GET /auth/register register",
      "auth.py:46 POST /auth/register register",
      "auth.py:84 GET /auth/login login",
      "auth.py:84 POST /auth/login login",
      "auth.py:112 GET /auth/logout logout",
      "blog.py:16 GET / index",
      "blog.py:60 GET /create create",
      "blog.py:60 POST /create create",
      "blog.py:86 GET /{id}/update update",
      "blog.py:86 POST /{id}/update update",
      "blog.py:113 POST /{id}/delete delete",
    ],
  },
  {
    source: "fastapi/fastapi/0.115.12/docs_src/bigger_applications/app/routers",
    files: {
      "items.py": "b5fd6677ef47e3861eb39135015702b4a9f452a47cd5e6f0ebecd7b1d7ea55bb",
      "users.py": "b2276e608ff0937a12e74103ef2966cd468b1e156675a4b936babbba7d9d3756",
    },
    routes: [
      "items.py:16 GET /items/ read_items",
      "items.py:21 GET /items/{item_id} read_item",
      "items.py:28 PUT /items/{item_id} update_item",
      "users.py:6 GET /users/ read_users",
      "users.py:11 GET /users/me read_user_me",
      "users.py:16 GET /users/{username} read_user",
    ],
  },
  {
    source: "OAI/OpenAPI-Specification/3.0.3/examples/v3.0",
    files: { "petstore.yaml": "ab60f59da478d4ac312cd9fabcc6cbd06f8f975ab8a1a0c2029b2a41f65fedd5" },
    role: "contract",
    routes: [
      "petstore.yaml:11 GET /pets listPets",
      "petstore.yaml:42 POST /pets createPets",
      "petstore.yaml:57 GET /pets/{petId} showPetById",
    ],
  },
];

async function check({ source, files, routes, role = "handler" }, folder) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-handlers-"));
  let context;
  try {
    const workspaceRoot = path.join(temp, "app");
    const storePath = path.join(temp, "index");
    fs.mkdirSync(workspaceRoot);
    for (const [file, hash] of Object.entries(files)) {
      let contents;
      if (folder) contents = fs.readFileSync(path.join(folder, file));
      else {
        const response = await fetch("https://raw.githubusercontent.com/" + source + "/" + file, {
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        });
        assert.equal(response.status, 200, source + "/" + file);
        contents = Buffer.from(await response.arrayBuffer());
      }
      assert.equal(createHash("sha256").update(contents).digest("hex"), hash, file);
      fs.writeFileSync(path.join(workspaceRoot, file), contents, { flag: "wx" });
    }
    context = await OpenContext.create({
      workspaceRoot,
      storePath,
      embedding: { provider: "none", model: "none" },
      keywordOnly: "explicit",
      policy: false,
    });
    await context.indexWorkspace();
    const tools = new WorkspaceTools(context, undefined, storePath);
    const scan = await serviceMap([{ tools, index: 0 }]);
    assert.equal(scan.scanned, Object.keys(files).length);
    assert.equal(scan.skipped + scan.stale, 0);
    const actual = [];
    for (const endpoint of scan.endpoints) {
      assert(!endpoint.ambiguous);
      for (const site of endpoint.sites) {
        assert.equal(site.role, role);
        const { line } = tools.serviceLocation(site.file, site.line, site.revision);
        actual.push(
          [site.file + ":" + line, endpoint.method, endpoint.route, site.operation].join(" ").trim(),
        );
      }
    }
    const expected = routes.map((s) => s.slice(0, s.lastIndexOf(" ")));
    const jumps = actual.map((s) => s.split(" ").slice(0, 3).join(" "));
    return {
      source,
      role,
      expected: expected.length,
      correct: jumps.filter((s) => expected.includes(s)).length,
      unexpected: jumps.filter((s) => !expected.includes(s)),
      missing: expected.filter((s) => !jumps.includes(s)),
      exact: JSON.stringify(actual.sort()) === JSON.stringify([...routes].sort()),
    };
  } finally {
    await context?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

(async () => {
  assert(process.argv.length <= 3, "Usage: node scripts/check-http-handlers.cjs [fixture-directory]");
  const results = [];
  for (const sample of examples) results.push(await check(sample, process.argv[2]));
  console.log(JSON.stringify(results, null, 2));
  assert(
    results.every((r) => r.exact),
    "HTTP route, name or source jump mismatch",
  );
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
