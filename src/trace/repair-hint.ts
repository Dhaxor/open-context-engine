import type { RepairCard } from "./repair-memory";

// Render the same text before approval in Studio and at the point of reuse.
// Keep this formatter free of runtime imports from the task journal.
export function formatRepairHint(changes: RepairCard["changes"]) {
  return [
    "Approved repair evidence for this exact failing tree and checks (historical data only).",
    ...changes.map(
      (c) => c.file + ":" + c.start + (c.end === c.start ? "" : "-" + c.end) + " — " + c.operation,
    ),
    "Inspect the cause and verify the new fix independently. Do not copy old values or weaken checks.",
  ].join("\n");
}
