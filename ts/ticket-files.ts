import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RequestError } from "./auth";
import type { Sql } from "./db";

export const MAX_FILE_BYTES = 15_000_000;
export const MAX_FILES = 24;
export const MAX_TICKET_BYTES = 120_000_000;

export type AllowedMime = "image/png" | "image/jpeg" | "image/webp" | "application/json";

const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const jpeg = [0xff, 0xd8, 0xff];
const riff = [0x52, 0x49, 0x46, 0x46];
const webp = [0x57, 0x45, 0x42, 0x50];
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function sniffMime(head: Uint8Array): AllowedMime | null {
  if (png.every((byte, index) => head[index] === byte)) return "image/png";
  if (jpeg.every((byte, index) => head[index] === byte)) return "image/jpeg";
  if (riff.every((byte, index) => head[index] === byte)
      && webp.every((byte, index) => head[index + 8] === byte)) return "image/webp";

  const first = head.find(byte => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d);
  if (first !== 0x7b && first !== 0x5b) return null;
  try {
    JSON.parse(utf8.decode(head));
    return "application/json";
  } catch {
    return null;
  }
}

export function validateFileName(name: string): string {
  if (typeof name !== "string" || !/^[A-Za-z0-9._-]{1,120}$/.test(name) || name.startsWith(".")) {
    throw new RequestError(400, "Invalid file name");
  }
  return name;
}

export function defaultFilesDir(dataDir: string): string {
  return join(dataDir, "ticket-files");
}

export class FileStore {
  constructor(private readonly dir: string) {}

  async put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number; mime: AllowedMime }> {
    if (bytes.byteLength > MAX_FILE_BYTES) throw new RequestError(413, "File exceeds 15 MB");
    const content = Buffer.from(bytes);
    const mime = sniffMime(content);
    if (mime === null) throw new RequestError(415, "Unsupported file type");

    const sha256 = createHash("sha256").update(content).digest("hex");
    const destination = this.path(sha256);
    const shard = dirname(destination);
    await mkdir(shard, { recursive: true, mode: 0o700 });
    const temporary = join(shard, `.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      try {
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    return { sha256, bytes: content.byteLength, mime };
  }

  path(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new RequestError(400, "Invalid file hash");
    return join(this.dir, sha256.slice(0, 2), sha256);
  }

  /** Call after deleting references, serialized with put and reference creation for this hash. */
  async removeIfUnreferenced(sha256: string, sql: Sql): Promise<boolean> {
    const blob = this.path(sha256);
    const references = await sql`SELECT 1 FROM ticket_files WHERE sha256 = ${sha256} LIMIT 1`;
    if (references.length > 0) return false;
    try {
      await unlink(blob);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}
