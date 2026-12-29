import { parseSyncPackage, type SyncPackage } from "../sync-items";

const encoding = new TextEncoder();
const magic = encoding.encode("Trace sync v1\n");
// Fixed parameters, no file-controlled iteration counts. Fresh salt and
// nonce per write, and the entire header is authenticated with the content.
const prefix = magic.length + 16 + 12;
export const maxFileBytes = 2 * 1024 * 1024;
async function key(passphrase: string, salt: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt") {
  if (passphrase.trim().length < 14 || passphrase.length > 512)
    throw Error("Use a unique passphrase of 14–512 characters.");
  if (!globalThis.crypto?.subtle) throw Error("Open Studio on localhost with Web Crypto available.");
  const bytes = encoding.encode(passphrase);
  try {
    const source = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" },
      source,
      { name: "AES-GCM", length: 256 },
      false,
      [usage],
    );
  } finally {
    bytes.fill(0);
  }
}
function params(header: Uint8Array<ArrayBuffer>) {
  return { name: "AES-GCM", iv: header.slice(-12), additionalData: header, tagLength: 128 };
}
export async function seal(data: SyncPackage, phrase: string) {
  const plain = encoding.encode(JSON.stringify(parseSyncPackage(data)));
  try {
    if (plain.length > maxFileBytes - prefix - 16)
      throw Error("Select fewer items. The file limit is 2 MiB.");
    const header = crypto.getRandomValues(new Uint8Array(prefix));
    header.set(magic);
    const k = await key(phrase, header.slice(magic.length, -12), "encrypt");
    const cipher = await crypto.subtle.encrypt(params(header), k, plain);
    const out = new Uint8Array(prefix + cipher.byteLength);
    out.set(header);
    out.set(new Uint8Array(cipher), prefix);
    return out;
  } finally {
    plain.fill(0);
  }
}
export async function unseal(data: Uint8Array, phrase: string) {
  if (data.length <= prefix + 16 || data.length > maxFileBytes || !magic.every((v, i) => data[i] === v))
    throw Error("Choose a Trace sync file up to 2 MiB.");
  const header = data.slice(0, prefix);
  const k = await key(phrase, header.slice(magic.length, -12), "decrypt");
  let raw: unknown;
  try {
    const bytes = new Uint8Array(await crypto.subtle.decrypt(params(header), k, data.slice(prefix)));
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } finally {
      bytes.fill(0);
    }
  } catch {
    throw Error("Unable to unlock. Check the passphrase and the file.");
  }
  return parseSyncPackage(raw);
}
export async function readSyncFile(file: File) {
  if (!file.size || file.size > maxFileBytes) throw Error("Choose a Trace sync file up to 2 MiB.");
  return new Uint8Array(await file.arrayBuffer());
}
export type SyncHandle = {
  requestPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState>;
  getFile: () => Promise<File>;
  createWritable: (options: {
    mode: "exclusive";
  }) => Promise<Pick<FileSystemWritableFileStream, "abort" | "write" | "close">>;
};
// For user-selected synced folders only. No handles or phrases are persisted.
// Check for a changed file AFTER obtaining the writer. Another computer may
// still change a remote copy; cross-host conflict handling belongs to the drive.
export async function updateFile(handle: SyncHandle, original: Uint8Array, next: Uint8Array<ArrayBuffer>) {
  const writer = await handle.createWritable({ mode: "exclusive" });
  try {
    const now = await readSyncFile(await handle.getFile());
    if (now.length !== original.length || !now.every((v, i) => v === original[i]))
      throw Error("The file changed. Reopen it to compare both versions.");
    await writer.write(next);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}
