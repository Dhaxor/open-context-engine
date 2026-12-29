import { expect, it } from "vitest";
import { sourcesForTarget } from "./visual-source";
it("ranks explicit markers before test ids and guesses and only reads allowed source files", () => {
  const files = new Map([
    [
      "src/View.tsx",
      'export function View() {\n return <button data-trace-source="src/View.tsx:2">Pay now</button>\n}',
    ],
    ["ui/Card.vue", '<button data-testid="confirm">Pay now</button>'],
    ["views/Other.html", "<span>Pay now</span>"],
    ["src/a.test.tsx", "<button>Pay now</button>"],
    ["dist/script.js", "<button>Pay now</button>"],
  ]);
  const read = (file: string) => ({ text: files.get(file)!, revision: "current" });
  const out = sourcesForTarget(
    { source: "src/View.tsx:2", testId: "confirm", label: "Pay now" },
    [...files.keys()].reverse(),
    read,
  );
  expect(out.results.map((r) => r.reason)).toEqual(["source marker", "test identifier", "visible label"]);
  expect(out.results[0]).toMatchObject({
    file: "src/View.tsx",
    line: 2,
    component: "View",
    revision: "current",
  });
  expect(sourcesForTarget({ source: "../outside:1" }, [], read).results).toEqual([]);
  expect(sourcesForTarget({ label: "Pay now" }, ["unknown.tsx"], () => undefined).results).toEqual([]);
});
