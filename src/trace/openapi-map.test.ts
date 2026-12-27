import { expect, test } from "vitest";
import { ParserPool } from "../core/ast-graph-shared";
import { routeReferences } from "./service-map";

async function read(text: string, file = "api.yaml") {
  const pool = new ParserPool();
  try {
    return await routeReferences(pool, file, text);
  } finally {
    pool.disposeAll();
  }
}

test("points to JSON verb keys even with repeated verbs, escapes and unrelated mentions", async () => {
  const json = String.raw`{
  "openapi":"3.1.1",
  "info":{"title":"get", "description":"\"get\": {}"},
  "paths": {
    "/first":{"get":{"operationId":"first"}},
    "/second/{id}":{
      "\u0067et": {"operationId":"second"},
      "put":{"operationId":"replace"}
    }
  }
}`;
  const refs = await read(json.replace(/\n/g, "\r\n"), "openapi.json");
  expect(refs.map((s) => [s.line, s.operation, s.route])).toEqual([
    [5, "first", "/first"],
    [7, "second", "/second/{id}"],
    [8, "replace", "/second/{id}"],
  ]);
  expect(await read(JSON.stringify(JSON.parse(json)), "openapi.json")).toEqual(
    refs.map((r) => ({ ...r, line: 1 })),
  );
});
test("reads inline and block YAML, local schema references and status codes without disclosing examples", async () => {
  const refs = await read(
    `---
openapi: 3.0.3
paths:
  '/v1/pets/{id}':
    post: # operation starts here
      operationId: save
      requestBody:
        content:
          application/json:
            example: confidential
            schema: { $ref: '#/components/schemas/Input' }
      responses:
        201: { content: { application/json: { schema: { $ref: '#/components/schemas/Pet' } } } }
        403: { description: private }
        default: {}
        invalid: {}
    delete: {operationId: remove, responses: {'204': {}}}
components:
  schemas:
    Input: {}
    Pet: {}
`,
    "spec.yml",
  );
  expect(refs).toEqual([
    {
      role: "contract",
      route: "/v1/pets/{id}",
      method: "POST",
      operation: "save",
      line: 5,
      input: "Input",
      output: "Pet",
      codes: ["201", "403", "default"],
    },
    {
      role: "contract",
      route: "/v1/pets/{id}",
      method: "DELETE",
      operation: "remove",
      line: 17,
      codes: ["204"],
    },
  ]);
});
test("leaves aliases, tags, missing and remote schema refs unresolved", async () => {
  const refs = await read(`openapi: 3.1.0
sample: &private {operationId: hidden}
paths:
  /alias: {get: *private}
  /tag: {post: !unknown {operationId: hidden}}
  /actual:
    get:
      operationId: publicName
      responses:
        '200': {content: {application/json: {schema: {$ref: 'https://example.invalid/private'}}}}
  /missing:
    post:
      requestBody: {content: {application/json: {schema: {$ref: '#/components/schemas/Missing'}}}}
`);
  expect(refs).toHaveLength(2);
  expect(refs[0]).toMatchObject({ operation: "publicName", output: undefined });
  expect(refs[1].input).toBeUndefined();
  expect(JSON.stringify(refs)).not.toMatch(/alias|hidden|private|Missing/);
});
test("refuses invalid or ambiguous documents and ignores ordinary YAML", async () => {
  expect(await read("name: openapi\npaths: {}")).toEqual([]);
  await expect(read("openapi: 3.1.0\npaths: {", "bad.json")).rejects.toThrow();
  await expect(read("openapi: 3.1.0\npaths: {")).rejects.toThrow();
  await expect(read("openapi: 3.1.0\npaths: {}\n---\nopenapi: 3.0.0")).rejects.toThrow();
  await expect(read('{"openapi":"3.0.0","paths":{"/a":{"get":{},"get":{}}}}', "doc.json")).rejects.toThrow(
    /ambiguous/i,
  );
  await expect(read("openapi: 3.0.0\npaths:\n  /x:\n    get: {}\n    get: {}")).rejects.toThrow(/ambiguous/i);
});
