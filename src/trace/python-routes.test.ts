import { expect, test } from "vitest";
import { ParserPool } from "../core/ast-graph-shared";
import { routeReferences } from "./service-map";

async function read(...lines: string[]) {
  const pool = new ParserPool();
  try {
    return await routeReferences(pool, "routes.py", lines.join("\n"));
  } finally {
    pool.disposeAll();
  }
}

test("Flask bindings preserve keyword rules, multiple verbs and function evidence", async () => {
  const refs = await read(
    "from flask import Blueprint as Group, Flask",
    "app = Flask(__name__)",
    'bp: Group = Group("posts",__name__, url_prefix="/v2/<uuid:team>/")',
    '@app.route("/")',
    "def home(): pass",
    '@bp.route(rule="/<int:id>", methods=("get","POST","GET"))',
    "@requires_login",
    "def detail(id): pass",
    '@bp.delete("/<slug>")',
    "def remove(slug): pass",
  );
  expect(refs).toEqual([
    { role: "handler", method: "GET", route: "/", operation: "home", line: 4 },
    { role: "handler", method: "GET", route: "/v2/{team}/{id}", operation: "detail", line: 6 },
    { role: "handler", method: "POST", route: "/v2/{team}/{id}", operation: "detail", line: 6 },
    { role: "handler", method: "DELETE", route: "/v2/{team}/{slug}", operation: "remove", line: 9 },
  ]);
});
test("FastAPI supports aliases, empty paths under a prefix, stacked decorators and async functions", async () => {
  const refs = await read(
    "import fastapi as api",
    "service = api.FastAPI()",
    'group = api.APIRouter(prefix="/v1/items")',
    '@service.get("/list")',
    '@group.get("")',
    "async def all_items(): pass",
    '@group.api_route(path="/{sku}", methods=["PATCH", "PUT"])',
    'async def update_item(sku): return requests.get("/metadata?internal=yes")',
  );
  expect(refs).toEqual([
    { role: "handler", method: "GET", route: "/list", operation: "all_items", line: 4 },
    { role: "handler", method: "GET", route: "/v1/items", operation: "all_items", line: 5 },
    { role: "handler", method: "PATCH", route: "/v1/items/{sku}", operation: "update_item", line: 7 },
    { role: "handler", method: "PUT", route: "/v1/items/{sku}", operation: "update_item", line: 7 },
    { role: "client", method: "GET", route: "/metadata", line: 8 },
  ]);
});
test("does not fall back to a guessed prefix, converter, verb, constructor or nested binding", async () => {
  const refs = await read(
    "import flask",
    "from fastapi import APIRouter",
    "from another import Blueprint",
    "router = APIRouter(prefix=prefix)",
    '@router.get("/guessed")',
    "def guess(): pass",
    "router = APIRouter(**options)",
    '@router.get("/guessed")',
    "def again(): pass",
    'bp = flask.Blueprint("posts",__name__)',
    ...[
      'route("/<path:name>")',
      'get("/<custom:key>")',
      'get("/{literal}")',
      'get("/private?token=data")',
      'route("/verbs", methods=["DELETE",verb])',
      'route("/dynamic",**settings)',
      "route(DEST)",
      'route("/verbs", methods=enabled)',
      'get("/invalid", methods=["PUT"])',
      'get(f"/{name}")',
      'route("/duplicate", rule="/other")',
      'api_route("/api")',
    ].flatMap((s, i) => ["@bp." + s, "def fail" + i + "(): pass"]),
    "def factory(bp):",
    '    @bp.route("/shadowed")',
    "    def inner(): pass",
    'app = Blueprint("other",__name__)',
    '@app.get("/not-flask")',
    "def unrelated(): pass",
    "bp = object()",
    '@bp.get("/reassigned")',
    "def reassigned(): pass",
  );
  expect(refs).toEqual([]);
});
test("retains source order under the per-file cap for mixed clients and routes", async () => {
  const refs = await read(
    "from flask import Flask",
    "app=Flask(__name__)",
    ...Array.from({ length: 60 }, (_, i) => [
      '@app.route("/' + i + '",methods=["GET","POST"])',
      "def fn" + i + '(): return httpx.get("/read")',
    ]).flat(),
  );
  expect(refs).toHaveLength(101);
  expect(refs.slice(-3).map((s) => [s.method, s.route, s.line])).toEqual([
    ["GET", "/read", 68],
    ["GET", "/33", 69],
    ["POST", "/33", 69],
  ]);
});
