import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as os from "node:os";

export type Device = { family: "NVIDIA" | "AMD" | "Unified"; total: number; free: number };
const mib = 1024 ** 2;
export function parseDevices(value: string): Device[] {
  return value
    .trim()
    .split(/\r?\n/)
    .slice(0, 16)
    .flatMap((line) => {
      const match = /^\s*(\d{1,8})\s*,\s*(\d{1,8})\s*$/.exec(line);
      if (!match || +match[1] === 0 || +match[2] > +match[1]) return [];
      return [{ family: "NVIDIA" as const, total: +match[1] * mib, free: +match[2] * mib }];
    });
}
const run = promisify(execFile);
export function gpuFit(size: number, devices: Device[]) {
  const required = Math.ceil(1.25 * size) + 1024 * mib;
  const best = devices.slice().sort((a, b) => b.free - a.free)[0];
  return best && size > 0 ? { required, device: best.family, fits: best.free >= required } : undefined;
}
let cached: { observed: number; probe: Promise<Device[]> } | undefined;
export async function devices() {
  if (cached && Date.now() - cached.observed < 15000) return cached.probe;
  const probe = inspect();
  cached = { observed: Date.now(), probe };
  return probe;
}
async function inspect() {
  const rows: Device[] = [];
  if (process.platform === "darwin" && process.arch === "arm64") {
    return [
      {
        family: "Unified" as const,
        total: os.totalmem(),
        free: Math.min(os.totalmem(), process.availableMemory?.() ?? os.freemem()),
      },
    ];
  }
  if (process.platform === "linux") {
    try {
      const base = "/sys/class/drm/";
      for (const dir of fs
        .readdirSync(base)
        .filter((s) => /^card\d+$/.test(s))
        .slice(0, 16)) {
        const read = (file: string) => fs.readFileSync(base + dir + "/device/" + file, "utf8").trim();
        try {
          if (read("vendor") !== "0x1002") continue;
          const total = Number(read("mem_info_vram_total")),
            used = Number(read("mem_info_vram_used"));
          if (
            Number.isSafeInteger(total) &&
            Number.isSafeInteger(used) &&
            total > 0 &&
            used >= 0 &&
            used <= total
          )
            rows.push({ family: "AMD", total, free: total - used });
        } catch {
          /* Driver does not expose memory counters. */
        }
      }
    } catch {}
  }
  // Never resolve an executable, plug-in path or library from a checkout.
  const binaries =
    process.platform === "win32"
      ? ["C:\\Windows\\System32\\nvidia-smi.exe"]
      : process.platform === "linux"
        ? ["/usr/bin/nvidia-smi", "/usr/lib/wsl/lib/nvidia-smi"]
        : [];
  for (const binary of binaries) {
    if (!fs.existsSync(binary)) continue;
    try {
      const { stdout } = await run(
        binary,
        ["--query-gpu=memory.total,memory.free", "--format=csv,noheader,nounits"],
        {
          cwd: os.tmpdir(),
          timeout: 1600,
          maxBuffer: 8192,
          windowsHide: true,
          env: process.platform === "win32" ? { SystemRoot: "C:\\Windows" } : { LC_ALL: "C" },
        },
      );
      rows.push(...parseDevices(stdout));
      break;
    } catch {}
  }
  return rows;
}
