import { expect, it } from "vitest";
import { desktopLaunch } from "./launch";

it("keeps multi-part tool and model prices intact with workspace and command arguments", () => {
  expect(
    desktopLaunch([
      "app.exe",
      "--user-data-dir=C:\\temp",
      "--workspace",
      "C:\\sample project",
      "--check",
      "node --test",
      "--check=echo --rates",
      "--rates",
      "trace=1=2",
      "--tool-rates=mcp__docs__read=0.03,run-command=0",
      "--daily-usd",
      "3",
      "--reserve-usd=0.1",
      "--reserve-models",
      "trace=0.3",
    ]),
  ).toEqual({
    workspace: "C:\\sample project",
    check: ["node --test", "echo --rates"],
    rates: "trace=1=2",
    toolRates: "mcp__docs__read=0.03,run-command=0",
    dailyUsd: "3",
    reserveUsd: "0.1",
    reserveModels: "trace=0.3",
  });
});
it("does not inherit prices from URLs, trailing arguments or another launch", () => {
  desktopLaunch(["--daily-usd", "1", "--check", "node --test"]);
  expect(desktopLaunch(["trace://session/a?--rates=trace=0=0", "--", "--check", "node test.js"])).toEqual({
    check: [],
  });
  expect(desktopLaunch(["--workspace", "another"])).toEqual({ workspace: "another", check: [] });
});
it.each([
  ["--rates"],
  ["--tool-rates="],
  ["--daily-usd", "--reserve-usd", "1"],
  ["--check", " "],
  ["--rates", "trace=1=3", "--rates=trace=0=0"],
])("rejects ambiguous options beginning with %s", (...args) => {
  expect(() => desktopLaunch(args)).toThrow(/Provide|only once/);
});
