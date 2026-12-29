// Use the ID assigned to this developer plugin, never a borrowed publisher ID.
const fs = require("node:fs");
const path = require("node:path");
const [id, dest] = process.argv.slice(2);
if (!/^\d{8,24}$/.test(id ?? "") || !dest)
  throw Error("Use node integrations/figma/prepare.cjs <Figma plugin ID> <new output directory>");
fs.mkdirSync(dest, { recursive: false });
for (const file of ["code.js", "ui.html"])
  fs.copyFileSync(path.join(__dirname, file), path.join(dest, file), fs.constants.COPYFILE_EXCL);
fs.writeFileSync(
  path.join(dest, "manifest.json"),
  JSON.stringify(
    {
      name: "Trace · Export frame",
      id,
      api: "1.0.0",
      editorType: ["figma"],
      main: "code.js",
      ui: "ui.html",
      documentAccess: "dynamic-page",
      networkAccess: { allowedDomains: ["none"] },
    },
    null,
    2,
  ) + "\n",
  { flag: "wx" },
);
