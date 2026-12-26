import * as fs from "fs";
import * as path from "path";

/**
 * What git should see of `.open-context/`: only the files a team shares by
 * committing them. The index, sessions, memories, and audit log are one
 * machine's data, and the index alone can be hundreds of MB.
 */
export const GITIGNORE = `# Written by oce. The index, sessions, memories, and audit log stay on this
# machine; commit the files listed below to share them. Edit this as you like:
# oce never overwrites it.
*
!.gitignore
!config.json
!policy.json
!policy.lock
`;

/**
 * Create a store directory and keep its data out of the user's git repository.
 * Only the default `.open-context` gets the ignore file: a custom --store-path
 * may be a folder that holds the user's own files, which are not ours to hide.
 */
export function ensureStoreDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (path.basename(path.resolve(dir)) !== ".open-context") return;
  try {
    // "wx" fails when the file exists, so the user's own version always stays.
    fs.writeFileSync(path.join(dir, ".gitignore"), GITIGNORE, { flag: "wx" });
  } catch {
    // Exists, or a read-only folder. Neither is a reason to fail the command.
  }
}
