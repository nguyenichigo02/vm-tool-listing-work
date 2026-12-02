import { createWriteStream } from "node:fs";
import { access, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { StorageProvider } from "./types";

const UPLOAD_DIR = process.env.UPLOAD_DIR || "./uploads";

/**
 * Local disk storage provider
 * Stores files under UPLOAD_DIR with subdirectories
 */
export class LocalDiskStorage implements StorageProvider {
  private baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir || UPLOAD_DIR;
  }

  async putStream(key: string, stream: Readable, _mime?: string): Promise<void> {
    const filePath = this.resolvePath(key);
    await mkdir(dirname(filePath), { recursive: true });
    const writeStream = createWriteStream(filePath);
    await pipeline(stream, writeStream);
  }

  async putBuffer(key: string, buffer: Buffer, _mime?: string): Promise<void> {
    const filePath = this.resolvePath(key);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, buffer);
  }

  getPublicUrl(key: string): string {
    // In dev: serve via API route; in prod: Nginx /media/
    return `/api/files/${key}`;
  }

  async getBuffer(key: string): Promise<Buffer> {
    const filePath = this.resolvePath(key);
    try {
      return await readFile(filePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Storage file not found: ${key}`);
      }
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    const filePath = this.resolvePath(key);
    try {
      await unlink(filePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    const filePath = this.resolvePath(key);
    try {
      await access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /** Get absolute path for a key — strictly confined inside baseDir */
  resolvePath(key: string): string {
    if (!key || key.includes("\0") || key.includes("\\")) {
      throw new Error("Invalid storage key");
    }
    const base = resolve(this.baseDir);
    const target = resolve(base, key);
    if (target === base || !target.startsWith(`${base}${sep}`)) {
      throw new Error("Invalid storage key: path traversal blocked");
    }
    return target;
  }
}

/** Singleton instance */
let _storage: LocalDiskStorage | null = null;

export function getStorage(): LocalDiskStorage {
  if (!_storage) {
    _storage = new LocalDiskStorage();
  }
  return _storage;
}
