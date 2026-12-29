import * as fs from "node:fs";
import * as path from "node:path";
import { defaultStorePath } from "./context";
import { readStoreIdentity, type StoreIdentity } from "./sqlite-store";
import type { OpenContextConfig } from "./types";

/** Keep sessions, notes and audit history at the workspace store even when a
 * local-only session has to use a second database for keyword search. */
export type ActiveIndex = OpenContextConfig & { primaryStore?: string };

/** The sibling database is picked on the user's behalf. Do not follow a
 * workspace-provided indirection or open a hard link to a different database. */
export function keywordDirectory(primary: string): string {
  const dir = path.join(primary, "keyword");
  for (const name of ["", "context.db", "context.db-wal", "context.db-shm", "context.db-journal"]) {
    const file = path.join(dir, name);
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry) continue;
    if (name ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory()) {
      throw new Error(
        `Cannot use a linked or unexpected keyword index path at ${file}. The original index is unchanged.`,
      );
    }
  }
  return dir;
}

/** $0 defaults to no embeddings. Opening a paid index in that mode should
 * leave it usable after opt-out, including when the first build is in flight.
 * The store's own fallback guard still protects against concurrent changes. */
export function keywordIndexFor(config: ActiveIndex, recorded?: StoreIdentity | null): ActiveIndex {
  if (config.primaryStore || config.embedding.provider !== "none" || config.keywordOnly !== "fallback")
    return config;
  const primaryStore = config.storePath || defaultStorePath(config.workspaceRoot);
  const existing = recorded === undefined ? readStoreIdentity(primaryStore) : recorded;
  if (!existing?.hasVectors) return config;
  return { ...config, primaryStore, storePath: keywordDirectory(primaryStore) };
}
