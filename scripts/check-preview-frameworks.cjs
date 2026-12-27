// Offline compatibility test for the built server preview. The only host
// dependencies loaded by the trusted fixture are the two installed frameworks.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const {
  previewCommands,
  previewCopy,
  previewInput,
  runPreview,
  PreviewGate,
} = require("../dist/trace/server-preview");

const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Parcel review</title></head><body>
<p hidden>Ready for review</p><h1>Shipments</h1>
<button hidden id="load">Load parcels</button><p id="message">Idle</p>
<div id="actions"></div><script type="module" src="/review.js"></script>
</body></html>`;
const client = `
const message=document.querySelector("#message"), load=document.querySelector("#load");
load.hidden=false;
load.onclick=async()=>{
  load.disabled=true;
  const info=await fetch("/parcels",{method:"POST"}).then(res=>res.text());
  const approve=document.createElement("button");
  approve.textContent="Approve batch";
  approve.onclick=async()=>{
    const res=await fetch("/approve",{method:"POST"});
    message.textContent=await res.text();
  };
  message.textContent=info;
  document.querySelector("#actions").append(approve);
};
`;
const scenarios = [
  { click: "Load parcels", expected: "Ready for review" },
  { click: "Approve batch", expected: "Batch approved" },
];

async function exercise(kind) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace-framework-"));
  try {
    const events = path.join(root, "requests.txt");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    const write = (name, text) => fs.writeFileSync(path.join(repo, name), text);
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: repo,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: root,
          USERPROFILE: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: path.join(root, "empty.gitconfig"),
        },
      }).trim();
    const common = `
   const fs = require("node:fs");
   const host = process.env.HOST, port=Number(process.env.PORT);
   function api(req,res,next){
      if(req.method!=="POST"||!["/parcels","/approve"].includes(req.url))return next();
      fs.appendFileSync(${JSON.stringify(events)},req.url+"\\n");
      setTimeout(()=>res.end(req.url==="/parcels"?"Ready for review":"Batch approved"),80);
   }
   `;
    const server =
      kind === "express"
        ? `
   const app=require(${JSON.stringify(require.resolve("express"))})();
   app.use(api);
   app.get("/review",(req,res)=>res.sendFile("index.html",{root:__dirname}));
   app.get("/review.js",(req,res)=>res.sendFile("review.js",{root:__dirname}));
   app.listen(port,host);`
        : `
   import(${JSON.stringify(pathToFileURL(require.resolve("vite")).href)}).then(async ({createServer})=>{
     const server=await createServer({
       root:process.cwd(), configFile:false, optimizeDeps:{ noDiscovery:true },
       server:{host,port,strictPort:true, hmr:false},
       plugins:[{name:"offline-review", configureServer(server){server.middlewares.use(api);}}]
     });
     await server.listen();
   });`;
    write("index.html", html);
    write("review.js", client);
    write("server.cjs", common + server);
    git("init", "-q");
    git("add", "--all");
    const copy = await previewCopy(repo, git("write-tree"), () => true);
    const config = previewCommands("node server.cjs", undefined, "/review");
    const gate = new PreviewGate(config),
      session = {};
    const run = async (steps) => {
      const input = previewInput({ viewport: kind === "express" ? "mobile" : "tablet", steps });
      const approval = gate.review(session, "rev", copy, input);
      gate.consume(session, "rev", copy, input, approval.ticket);
      return runPreview(copy, config, input, AbortSignal.timeout(45000));
    };
    const result = await run(scenarios);
    assert.equal(result.width, kind === "express" ? 390 : 768);
    assert.deepEqual(result.snapshot.steps, scenarios);
    assert.deepEqual(result.problems, []);
    assert(result.targets.some((t) => t.description.includes("Approve batch")));
    assert.deepEqual(
      result.requests.filter((r) => r.method === "POST").map((r) => r.path),
      ["/parcels", "/approve"],
    );
    assert.equal(fs.readFileSync(events, "utf8"), "/parcels\n/approve\n");
    // A failed middle assertion must not execute a later mutation.
    await assert.rejects(
      run([scenarios[0], { expected: "Not present" }, scenarios[1]]),
      /Step 2.*Expected text was not visible/,
    );
    assert.equal(fs.readFileSync(events, "utf8"), "/parcels\n/approve\n/parcels\n");
    console.log(
      kind + " " + require(kind + "/package.json").version + " passed: ordered capture and stop at step 2",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
(async () => {
  for (const kind of ["express", "vite"]) await exercise(kind);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
