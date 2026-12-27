import { expect, test } from "vitest";
import { fileConventions } from "./conventions";

test("proposes only consistent local formatting, never arbitrary file text", () => {
  const lines = ["const privateText = 'secret';", "  first", "    inner", "    inner", "  second", ""];
  expect(fileConventions(lines.join("\n"))).toEqual(["Indent with 2 spaces.", "Use LF line endings."]);
  expect(fileConventions(lines.join("\r\n").replaceAll("  ", "\t"))).toEqual([
    "Indent with tabs.",
    "Use CRLF line endings.",
  ]);
  expect(fileConventions(lines.join("\n").replace("  first", "   first").replace("\n", "\r\n"))).toEqual([]);
  expect(fileConventions("  one\n    two\n")).toEqual([]);
});
