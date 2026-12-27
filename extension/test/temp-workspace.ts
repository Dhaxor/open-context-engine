import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, onTestFinished } from "vitest";

// Scope every path to this suite. If a late index notification recreates a
// closed workspace on Windows, suite teardown still owns its parent.
const suite = mkdtempSync(join(tmpdir(), "oce-tests-"));
function remove(root: string) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
afterAll(() => remove(suite));

/** Only remove the directory created here, never the active workspace or
 * selected index. Either could change while the test is running. */
export function temporaryWorkspace(label: string, lifetime: "test" | "suite" = "test"): string {
    if (!/^[a-z-]+$/.test(label)) throw new Error("Expected a fixture label");
    const root = mkdtempSync(join(suite, `oce-${label}-`));
    if (lifetime === "test") onTestFinished(() => remove(root));
    return root;
}
