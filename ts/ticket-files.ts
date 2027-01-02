import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RequestError } from "./auth";
import type { Sql } from "./db";

export const MAX_FILE_BYTES = 15_000_000;
export const MAX_FILES = 24;
export const MAX_TICKET_BYTES = 120_000_000;

type PreviewMime = "image/png" | "image/jpeg" | "image/webp";
type SniffedMime = PreviewMime | "application/json" | "application/pdf" | "image/gif";
type FileMime = SniffedMime | "application/octet-stream";

const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const jpeg = [0xff, 0xd8, 0xff];
const riff = [0x52, 0x49, 0x46, 0x46];
const webp = [0x57, 0x45, 0x42, 0x50];
const pdf = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const gif = [0x47, 0x49, 0x46, 0x38]; // GIF8
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function isPreviewImage(mime: string | null): mime is PreviewMime {
  return mime === "image/png" || mime === "image/jpeg" || mime === "image/webp";
}

export function sniffMime(head: Uint8Array): SniffedMime | null {
  if (png.every((byte, index) => head[index] === byte)) return "image/png";
  if (jpeg.every((byte, index) => head[index] === byte)) return "image/jpeg";
  if (riff.every((byte, index) => head[index] === byte)
      && webp.every((byte, index) => head[index + 8] === byte)) return "image/webp";
  if (pdf.every((byte, index) => head[index] === byte)) return "application/pdf";
  if (gif.every((byte, index) => head[index] === byte)
      && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61) return "image/gif";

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

export function fileDownloadHeaders(name: string, mime: string) {
  return {
    "content-type": isPreviewImage(mime) || mime === "image/gif" ? mime : "application/octet-stream",
    "content-disposition": `attachment; filename="${validateFileName(name)}"`,
    "x-content-type-options": "nosniff",
  };
}

export function defaultFilesDir(dataDir: string): string {
  return join(dataDir, "ticket-files");
}

export class FileStore {
  constructor(private readonly dir: string) {}

  async put(bytes: Uint8Array, direction: "in" | "out"): Promise<{ sha256: string; bytes: number; mime: FileMime }> {
    if (bytes.byteLength > MAX_FILE_BYTES) throw new RequestError(413, "File exceeds 15 MB");
    const content = Buffer.from(bytes);
    const mime = sniffMime(content);
    if (direction !== "in" && !isPreviewImage(mime) && mime !== "application/json") {
      throw new RequestError(415, "Unsupported file type");
    }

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
    return { sha256, bytes: content.byteLength, mime: mime ?? "application/octet-stream" };
  }

  path(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new RequestError(400, "Invalid file hash");
    return join(this.dir, sha256.slice(0, 2), sha256);
  }

  /** Call after deleting references, serialized with put and reference creation for this hash. */
  async removeIfUnreferenced(sha256: string, sql: Sql): Promise<boolean> {
    const blob = this.path(sha256);
    const references = await sql`SELECT 1 FROM ticket_files WHERE sha256 = ${sha256}
      UNION ALL SELECT 1 FROM chat_files WHERE sha256 = ${sha256} LIMIT 1`;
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
