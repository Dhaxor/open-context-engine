// Validate the actual outbound requests against two local schema files.
// No network or account access. Run after npm run build.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { buildSchema, parse, validate, getVariableValues } = require("graphql");
const { issueFeeds } = require("../dist/trace/issue-feeds");

async function main([linear, jira]) {
  assert(linear && jira, "Usage: node scripts/check-issue-contracts.cjs linear.graphql jira.json");
  const schema = buildSchema(readFileSync(linear, "utf8"), { assumeValidSDL: true });
  const api = JSON.parse(readFileSync(jira, "utf8"));
  const id = "00000000-0000-4000-8000-000000000001";
  const calls = [];
  const feeds = issueFeeds(
    { linearIssues: id, jiraIssues: id + "/OR" },
    { OCE_LINEAR_ACCESS_TOKEN: "fixture", OCE_JIRA_ACCESS_TOKEN: "fixture" },
    async (url, request) => {
      calls.push([new URL(url), request]);
      return Response.json(
        request.body ? { data: { team: { id, key: "OR", issues: { nodes: [] } } } } : { issues: [] },
      );
    },
  );
  for (const source of feeds.sources) await feeds.read(source.id, new AbortController().signal);
  assert.equal(calls.length, 2);
  const [[endpoint, linearRequest], [search, jiraRequest]] = calls;
  assert.equal(endpoint.href, "https://api.linear.app/graphql");
  const { query, variables } = JSON.parse(linearRequest.body);
  const document = parse(query);
  assert.deepEqual(
    validate(schema, document).map((e) => e.message),
    [],
  );
  assert.equal(document.definitions.length, 1);
  const operation = document.definitions[0];
  assert.equal(operation.operation, "query");
  assert.deepEqual(getVariableValues(schema, operation.variableDefinitions, variables).coerced, { team: id });

  assert.equal(jiraRequest.method, "GET");
  assert.equal(search.origin, "https://api.atlassian.com");
  const base = "/ex/jira/" + id;
  assert.equal(search.pathname, base + "/rest/api/3/search/jql");
  const get = api.paths[search.pathname.slice(base.length)].get;
  const params = Object.fromEntries(get.parameters.filter((p) => p.in === "query").map((p) => [p.name, p]));
  assert.deepEqual([...search.searchParams.keys()].sort(), ["fields", "jql", "maxResults"]);
  for (const p of Object.values(params)) if (p.required) assert(search.searchParams.has(p.name), p.name);
  assert.equal(params.jql.schema.type, "string");
  assert.match(search.searchParams.get("jql"), /^project = "OR" AND /);
  assert.equal(params.maxResults.schema.type, "integer");
  assert.equal(search.searchParams.get("maxResults"), "30");
  assert.equal(params.fields.schema.type, "array");
  assert.equal(params.fields.schema.items.type, "string");
  assert.equal(search.searchParams.get("fields"), "project,summary,description,status,updated");
  const response = get.responses[200].content["application/json"].schema;
  const results = api.components.schemas[response.$ref.split("/").pop()];
  assert.equal(results.properties.issues.type, "array");
  console.log("Linear query and variables, Jira search parameters and response envelope passed offline.");
}
main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
