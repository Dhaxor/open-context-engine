import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readAlerts } from "../alerts";
import { readLayout } from "../layout-prefs";

/** Electron gets a fresh HTTP origin at launch. Keep only validated layout data
 * in its profile. No renderer-controlled path or raw renderer payload is saved. */
class ProfileFile {
  private file: string;
  constructor(
    dir: string,
    name: string,
    private parse: (raw: unknown) => unknown,
  ) {
    this.file = join(dir, name);
  }
  read(): string | null {
    try {
      const cleaned = this.parse(readFileSync(this.file, "utf8"));
      return cleaned ? JSON.stringify(cleaned) : null;
    } catch {
      return null;
    }
  }
  save(raw: unknown): boolean {
    const layout = this.parse(raw);
    if (!layout) return false;
    const pending = this.file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(pending, JSON.stringify(layout), { mode: 0o600, flag: "wx" });
      renameSync(pending, this.file);
      return true;
    } catch {
      try {
        unlinkSync(pending);
      } catch {}
      return false;
    }
  }
}

export class LayoutStore extends ProfileFile {
  constructor(dir: string) {
    super(dir, "studio-layout.json", readLayout);
  }
}

export class AlertStore extends ProfileFile {
  constructor(dir: string) {
    super(dir, "studio-alerts.json", readAlerts);
  }
}
