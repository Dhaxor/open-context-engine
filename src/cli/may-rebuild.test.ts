import * as os from "os";
import { expect, it, vi } from "vitest";

/** What each command passes to resolveConfig, which stops it there. */
const asked: Record<string, unknown>[] = [];
vi.mock("./config", async (original) => ({
  ...(await original<typeof import("./config")>()),
  resolveConfig: (_opts: unknown, _io: unknown, how: Record<string, unknown> = {}) => { asked.push(how); throw new Error("stop here"); },
}));
vi.mock("../core/license", async (original) => ({ ...(await original<typeof import("../core/license")>()), isEntitled: () => true }));

import { buildProgram } from "./index";
import { createCliIo } from "./io";

// Without the permission, choosing another provider would fail on `oce watch`
// or `oce mcp`; with it, a search could clear the index it was asked about.
it.each([
  [true, "index"], [true, "watch"], [true, "mcp"], [true, "pull-index x.db.gz"], [true, "push-index x.db.gz"],
  [false, "push-index x.db.gz --no-index"], [false, "search alpha"], [false, "status"], [false, "map"],
])("may rebuild the index: %s for oce %s", async (allowed, command) => {
  asked.length = 0;
  const io = createCliIo({ out: () => {}, err: () => {} });
  await expect(buildProgram(io).parseAsync([...command.split(" "), "-w", os.tmpdir()], { from: "user" })).rejects.toThrow("stop here");
  expect(!!asked[0].mayRebuild).toBe(allowed);
});
