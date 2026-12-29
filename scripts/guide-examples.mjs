// Render working examples into the initial HTML, even for readers without JavaScript.
import { clients, samplePath, serverConfig, setupStep, evaluatePacking, proposals } from "../web/guide-tools.mjs";

function configExample(client) {
  const id = client === "picker" ? "copilot" : client;
  const [instruction, command] = setupStep(id);
  const choices = Object.entries(clients).map(([key, { label }]) =>
    `<option value="${key}">${label}</option>`
  ).join("");
  const pick = client === "picker" ? `
    <label data-enhance hidden>MCP client
      <select data-client>${choices}</select>
    </label>` : "";
  return `<div class="guide-example" data-config="${id}">
    <div data-enhance hidden>${pick}
      <div data-folder-picker hidden>
        <label for="project-path">Full project path</label>
        <div class="path-row">
          <input id="project-path" type="text" data-folder value="${samplePath}" maxlength="512" spellcheck="false" autocomplete="off" autocapitalize="off" aria-describedby="path-hint config-status">
          <button type="button" data-reset-path>Use example</button>
        </div>
        <p class="guide-note" id="path-hint">Use a local project folder. Windows paths work with single backslashes here. The preview adds JSON escaping in your browser.</p>
      </div>
    </div>
    <div class="example-top">
      <strong data-file>${clients[id].file}</strong>
      <button type="button" data-copy-json data-enhance hidden>Copy JSON</button>
    </div>
    <div class="guide-status" id="config-status" role="status" data-status></div>
    <pre tabindex="0" aria-label="MCP configuration"><code data-json>${JSON.stringify(serverConfig(id), null, 2)}</code></pre>
    <p class="guide-note" data-instruction>${instruction}</p>
    <pre tabindex="0" aria-label="Setup command"><code data-preview>${command}</code></pre>
  </div>`;
}

function packingExample() {
  const options = Object.entries(proposals).map(([key, value]) =>
    `<label><input type="radio" name="formula" value="${key}"${key === "original" ? " checked" : ""}>${value.label}</label>`
  ).join("\n        ");
  const tests = evaluatePacking("original");
  const rows = tests.map(({count, actual, expected, pass}) =>
    `<tr><th scope="row">${count}</th><td>${expected}</td><td data-actual>${actual}</td><td data-result="${pass ? "pass" : "fail"}">${pass ? "Pass" : "Fail"}</td></tr>`
  ).join("\n        ");
  return `<div class="guide-example" data-packing>
    <fieldset hidden>
      <legend>Choose a calculation to run all six tests</legend>
      <div class="example-choices">
        ${options}
      </div>
    </fieldset>
    <pre tabindex="0" aria-label="Calculation under test"><code data-formula>return ${proposals.original.expression};</code></pre>
    <div class="example-table">
      <table>
        <caption>Shipping boxes for each order</caption>
        <thead><tr><th scope="col">Books</th><th scope="col">Expected</th><th scope="col">Actual</th><th scope="col">Result</th></tr></thead>
        <tbody>
        ${rows}
        </tbody>
      </table>
    </div>
    <div role="status" aria-atomic="true" class="example-verdict">
      <strong data-total>${tests.filter(test => test.pass).length} of ${tests.length} passed</strong>
      <p data-review>${proposals.original.review}</p>
    </div>
  </div>`;
}

export function renderGuideExample(html, which) {
  if (!which) return html;
  const marker = /<!-- example:start -->[\s\S]*?<!-- example:end -->/g;
  if ((html.match(marker) ?? []).length !== 1) throw new Error("Expected one guide example for " + which);
  const block = which === "packing" ? packingExample() : configExample(which);
  return html.replace(marker, () => `<!-- example:start -->\n  ${block}\n  <!-- example:end -->`);
}
