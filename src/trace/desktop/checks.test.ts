import { describe, expect, it, vi } from "vitest";
import { createCheckChooser } from "./checks";

describe("desktop task check approval", () => {
  const trusted = () => true;
  it("refuses custom text, child windows and existing launch settings before prompting", async () => {
    const confirm = vi.fn(async () => true);
    const choose = createCheckChooser([]);
    for (const input of ["npm test && echo no", "npm test\n", null, ["npm test"], {}])
      expect(await choose(input, trusted, confirm)).toBe(false);
    expect(await choose("npm test", () => false, confirm)).toBe(false);
    expect(await createCheckChooser(["make"])("npm test", trusted, confirm)).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("locks the prompt, checks the frame again and installs only a confirmed preset", async () => {
    const commands: string[] = [];
    const choose = createCheckChooser(commands);
    const allowed = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const pending = choose("npm test", allowed, async () => true);
    expect(await choose("node --test", trusted, async () => true)).toBe(false);
    expect(await pending).toBe(false);
    expect(await choose("npm test", trusted, async () => false)).toBe(false);
    await expect(
      choose("npm test", trusted, async () => {
        throw Error("closed");
      }),
    ).rejects.toThrow("closed");
    expect(commands).toEqual([]);
    expect(await choose("node --test", trusted, async (command) => command === "node --test")).toBe(true);
    expect(await choose("npm test", trusted, async () => true)).toBe(false);
    expect(commands).toEqual(["node --test"]);
  });
});
