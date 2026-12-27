// Build the Trace Studio bundle.
//
// Mirrors extension/build.js — esbuild, no second build system in this repo.
// Everything is bundled into static files served from dist/trace/studio, so React
// and cmdk stay devDependencies: the published package ships static assets, not
// a runtime dependency on a UI framework.
//
// The :root custom properties are generated from src/trace/tokens.ts and
// inlined into the shell at build time. That is what makes tokens.ts the single
// source for both Studio and the TUI — there is no CSS file with a second copy
// of the palette to drift.

const crypto = require("crypto");
const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const args = new Set(process.argv.slice(2));
const watch = args.has("--watch");
const minify = args.has("--minify");

const outdir = path.join(__dirname, "dist", "trace", "studio");

/** Run tokens.ts through esbuild so the build never depends on `tsc` having
 *  already emitted, and so a token change is picked up on every build. */
async function renderTokens() {
  const built = await esbuild.build({
    entryPoints: [path.join(__dirname, "src", "trace", "tokens.ts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    logLevel: "silent",
  });
  const module = { exports: {} };
  new Function("module", "exports", built.outputFiles[0].text)(module, module.exports);
  return module.exports.cssVariables();
}

/** Content stamp for the bundle URLs.
 *
 *  The filenames are stable across releases, so without this an upgraded `oce`
 *  can serve a new API to a Studio the browser still has cached — which shows
 *  up as mysteriously missing data rather than as an error. Stamping the query
 *  makes a new build a new URL, which no cache can confuse with the old one. */
function stamp(file) {
  const contents = fs.readFileSync(file);
  return crypto.createHash("sha256").update(contents).digest("hex").slice(0, 8);
}

function shell(css, jsStamp, cssStamp) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<title>Trace</title>
<style>${css}</style>
<link rel="stylesheet" href="/studio.css?v=${cssStamp}" />
</head>
<body>
<div id="root"></div>
<script src="/studio.js?v=${jsStamp}"></script>
</body>
</html>
`;
}

const options = {
  entryPoints: [path.join(__dirname, "src", "trace", "studio", "main.tsx")],
  bundle: true,
  outfile: path.join(outdir, "studio.js"),
  platform: "browser",
  format: "iife",
  target: "es2020",
  jsx: "automatic",
  sourcemap: !minify,
  minify,
  // esbuild emits the imported CSS beside the JS using the entry's name.
  loader: { ".css": "css", ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl" },
  logLevel: "info",
};

/** The shell is written AFTER the bundle so it can stamp the real output. */
async function writeShell() {
  fs.mkdirSync(outdir, { recursive: true });
  const js = path.join(outdir, "studio.js");
  const css = path.join(outdir, "studio.css");
  fs.writeFileSync(
    path.join(outdir, "index.html"),
    shell(await renderTokens(), fs.existsSync(js) ? stamp(js) : "dev", fs.existsSync(css) ? stamp(css) : "dev"),
  );
}

// Self-contained views have no Studio transport. The offline viewer
// cannot connect anywhere. Each companion only needs its own origin.
async function buildStandalone(name,file,title){
  const online=name!=="reviewer";
  const config={...options,entryPoints:["src/trace/studio/"+name+".tsx"],outfile:path.join(outdir,name+".js"),
    write:false,sourcemap:false,minify:true,plugins:[{name,setup(build){
      build.onEnd(async result=>{
        if(result.errors.length)return;
        const get=ext=>result.outputFiles.find(file=>file.path.endsWith(ext)).text;
        const js=get(".js");
        if(/<\/script/i.test(js))throw Error("Cannot inline standalone review script");
        const hash=crypto.createHash("sha256").update(js).digest("base64");
        fs.writeFileSync(path.join(outdir,file),`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ${online?"connect-src 'self'; ":""}script-src 'sha256-${hash}'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trace · ${title}</title><style>${await renderTokens()}\n${get(".css")}</style></head>
<body><div id="root"></div><script>${js}</script></body></html>`);
      });
    }}]};
  if(watch)await (await esbuild.context(config)).watch();
  else await esbuild.build(config);
}

async function run() {
  fs.mkdirSync(outdir, { recursive: true });
  const bundled = ["@fontsource/ibm-plex-sans", "@fontsource/ibm-plex-mono", "lucide-react", "monaco-editor"];
  const notices = bundled.map(name => name + "\n\n" +
    fs.readFileSync(path.join(__dirname, "node_modules", name, "LICENSE"), "utf8"));
  notices.push("qrcode-generator\n"+fs.readFileSync(path.join(__dirname,"LICENSE"),"utf8").replace(/^Copyright .*$/m,"Copyright (c) 2009 Kazuhiko Arase"));
  fs.writeFileSync(path.join(outdir, "THIRD-PARTY.txt"), notices.join("\n\n"));
  await buildStandalone("reviewer","review.html","Peer review");
  await buildStandalone("handset","phone.html","Phone access");
  await buildStandalone("guest","live.html","Live review");
  // Keep the source editor off the initial conversation path.
  for (const [name, entry] of Object.entries({
    editor: "src/trace/studio/editor.ts",
    "editor.worker": "node_modules/monaco-editor/esm/vs/editor/editor.worker.js",
  })) {
    const config = { ...options, entryPoints: [entry], outfile: path.join(outdir, name + ".js"),
      globalName: name === "editor" ? "TraceEditor" : undefined };
    if (watch) await (await esbuild.context(config)).watch();
    else await esbuild.build(config);
  }
  if (watch) {
    const ctx = await esbuild.context({
      ...options,
      plugins: [{
        name: "restamp-shell",
        setup(build) { build.onEnd(() => writeShell()); },
      }],
    });
    await ctx.watch();
    console.log("[watch] esbuild watching Trace Studio…");
  } else {
    await esbuild.build(options);
    await writeShell();
    console.log(`[build] wrote ${path.relative(__dirname, outdir)}/{index.html,studio.js,studio.css}`);
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
