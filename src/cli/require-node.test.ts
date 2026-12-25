import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { MIN_NODE, nodeTooOld } from "./require-node";

describe("nodeTooOld", () => {
  it.each(["v22.12.0", "v22.22.2", "v24.0.0", "v26.1.0"])("accepts %s", (v) => {
    expect(nodeTooOld(v)).toBeNull();
  });

  it.each(["v18.20.4", "v20.20.2", "v22.0.0", "v22.11.0"])("names the version needed and the one found on %s", (v) => {
    expect(nodeTooOld(v)).toContain("22.12");
    expect(nodeTooOld(v)).toContain(v);
  });

  it("matches the version package.json asks for", () => {
    expect(JSON.parse(readFileSync("package.json", "utf8")).engines.node).toBe(`>=${MIN_NODE.join(".")}`);
  });
});
