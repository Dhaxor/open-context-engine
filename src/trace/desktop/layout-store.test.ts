import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLayout } from "../layout-prefs";
import { LayoutStore } from "./layout-store";

let profile: string | undefined;
function setup() {
  profile = mkdtempSync(join(tmpdir(), "trace-layout-"));
  return new LayoutStore(profile);
}
afterEach(() => {
  if (profile) rmSync(profile, { recursive: true, force: true });
  profile = undefined;
});

describe("Desktop layout storage", () => {
  it("persists the selected arrangement and names through a new shell", () => {
    const store = setup();
    expect(store.read()).toBeNull();
    expect(
      store.save(
        JSON.stringify({
          left: 256,
          right: 390,
          theme: "light",
          saved: [{ name: "Code", theme: "system", console: true }],
        }),
      ),
    ).toBe(true);
    const next = new LayoutStore(profile!);
    expect(readLayout(next.read())).toMatchObject({
      left: 256,
      right: 390,
      theme: "light",
      saved: [{ name: "Code", theme: "system", console: true }],
    });
    expect(next.save(JSON.stringify({ left: 204, saved: [] }))).toBe(true);
    expect(readLayout(store.read())).toMatchObject({ left: 204, saved: [] });
    expect(readdirSync(profile!)).toEqual(["studio-layout.json"]);
  });
  it("keeps only display preferences, bounded sizes and 12 distinct names", () => {
    const store = setup();
    const extra = "hidden-draft";
    const raw = {
      left: 0,
      right: 9000,
      theme: "other",
      extra,
      saved: [
        null,
        { name: "  " },
        { name: "Code", extra },
        { name: "Code" },
        ...Array.from({ length: 20 }, (_, i) => ({ name: String(i), extra })),
      ],
    };
    expect(store.save(JSON.stringify(raw))).toBe(true);
    const v = readLayout(store.read())!;
    expect(v).toMatchObject({ left: 204, right: 480, theme: "dark" });
    expect(v.saved).toHaveLength(12);
    expect(v.saved.map((n) => n.name).slice(0, 2)).toEqual(["Code", "0"]);
    expect(readFileSync(join(profile!, "studio-layout.json"), "utf8")).not.toContain(extra);
  });
  it.each([null, [], false, "[]", "{", "null", "X".repeat(8200)])(
    "declines an invalid payload without overwriting a layout (%#)",
    (value) => {
      const store = setup();
      expect(store.save('{"theme":"system"}')).toBe(true);
      expect(store.save(value)).toBe(false);
      expect(readLayout(store.read())?.theme).toBe("system");
    },
  );
  it("handles damaged or missing profile storage", () => {
    const store = setup();
    writeFileSync(join(profile!, "studio-layout.json"), "oops");
    expect(store.read()).toBeNull();
    expect(new LayoutStore(join(profile!, "absent")).save("{}")).toBe(false);
  });
});
