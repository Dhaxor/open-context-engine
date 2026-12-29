import { expect, it } from "vitest";
import { changedCheck } from "./check-inputs";

it.each([
  ["npm test", "tests/cart/returns.js"],
  ["npm run verify", "package.json"],
  ["pnpm check", "ui/package.json"],
  ["node _verify.js", "_verify.js"],
  ["node ./scripts/score.js", "scripts/score.js"],
  ['python3 "scripts/grading rules.py"', "scripts/grading rules.py"],
  ["node .\\scripts\\check.cjs", "scripts/check.cjs"],
  ["vitest run", "src/code.test.ts"],
  ["vitest run", "apps/editor/vitest.config.mts"],
  ["go test ./...", "carts/cart_test.go"],
  ["gradle test", "mobile/PriceTest.java"],
  ["bundle exec rspec", "spec/users/report_spec.rb"],
  ["pytest", "core/test_calc.py"],
  ["./run.sh", "run.sh"],
])("identifies the existing evidence for %s in %s", (cmd, path) => {
  expect(changedCheck(cmd, ["src/total.ts", path], true)).toBe(path);
});
it("does not turn ordinary source changes into runner changes", () => {
  for (const cmd of [
    "node --check price.js",
    "tsc price.js",
    "node calc.js price.js",
    "node app/price.js",
    "npm test",
  ]) {
    expect(changedCheck(cmd, ["price.js", "src/testimonial.ts", "scripts/contest.js"], true)).toBeUndefined();
  }
  expect(changedCheck("node test-refunds.js", ["unrelated.test.js"], false)).toBeUndefined();
});
