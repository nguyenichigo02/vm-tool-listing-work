import assert from "node:assert/strict";
import type { Readable } from "node:stream";
import test from "node:test";
import sharp from "sharp";
import type { StorageProvider } from "../storage/types";
import type { PrintifyClient } from "./client";
import { ensureVersionedPrintifyImage, PRINTIFY_ASSET_VERSION } from "./publish-image";

class MemoryStorage implements StorageProvider {
  readonly calls: string[] = [];
  readonly files = new Map<string, Buffer>();

  constructor(entries: Array<[string, Buffer]> = []) {
    for (const [key, value] of entries) this.files.set(key, value);
  }

  async putStream(_key: string, _stream: Readable, _mime: string): Promise<void> {
    throw new Error("putStream is not used by the resolver");
  }

  async putBuffer(key: string, buffer: Buffer, _mime: string): Promise<void> {
    this.calls.push(`write:${key}`);
    this.files.set(key, buffer);
  }

  getPublicUrl(key: string): string {
    return `/api/files/${key}`;
  }

  async getBuffer(key: string): Promise<Buffer> {
    this.calls.push(`read:${key}`);
    const value = this.files.get(key);
    if (!value) throw new Error(`Missing test file: ${key}`);
    return value;
  }

  async delete(key: string): Promise<void> {
    this.files.delete(key);
  }

  async exists(key: string): Promise<boolean> {
    return this.files.has(key);
  }
}

async function validSource(): Promise<Buffer> {
  return sharp({
    create: {
      width: 4200,
      height: 4800,
      channels: 4,
      background: { r: 20, g: 40, b: 60, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

function clientWithUploads(input: {
  calls: string[];
  imageId?: string;
  error?: Error;
}): PrintifyClient {
  return {
    uploadImageUrl: async ({ fileName, url }: { fileName: string; url: string }) => {
      input.calls.push(`upload-url:${fileName}:${url}`);
      if (input.error) throw input.error;
      return { id: input.imageId ?? "uploaded-image" };
    },
    uploadImageBase64: async ({ fileName }: { fileName: string }) => {
      input.calls.push(`upload-base64:${fileName}`);
      if (input.error) throw input.error;
      return { id: input.imageId ?? "uploaded-image" };
    },
  } as unknown as PrintifyClient;
}

test("reuses a current normalized image without reading storage or uploading", async () => {
  const storage = new MemoryStorage();
  const uploadCalls: string[] = [];

  const result = await ensureVersionedPrintifyImage({
    client: clientWithUploads({ calls: uploadCalls }),
    designId: "design-1",
    designStoragePath: "originals/design-1.png",
    cachedImageId: "printify-image-1",
    cachedAssetVersion: PRINTIFY_ASSET_VERSION,
    storage,
  });

  assert.deepEqual(result, {
    imageId: "printify-image-1",
    assetVersion: 1,
    normalizedStoragePath: "printify/normalized/v1/design-1.v1.png",
    reused: true,
  });
  assert.deepEqual(storage.calls, []);
  assert.deepEqual(uploadCalls, []);
});

test("normalizes and uploads again when the cached image is legacy version zero", async () => {
  const source = await validSource();
  const storage = new MemoryStorage([["originals/design-1.png", source]]);
  const uploadCalls: string[] = [];

  const result = await ensureVersionedPrintifyImage({
    client: clientWithUploads({ calls: uploadCalls, imageId: "normalized-image-1" }),
    designId: "design-1",
    designStoragePath: "originals/design-1.png",
    cachedImageId: "legacy-image",
    cachedAssetVersion: 0,
    storage,
    publicBaseUrl: "https://app.example.com",
  });

  assert.deepEqual(result, {
    imageId: "normalized-image-1",
    assetVersion: 1,
    normalizedStoragePath: "printify/normalized/v1/design-1.v1.png",
    reused: false,
  });
  assert.deepEqual(storage.calls, [
    "read:originals/design-1.png",
    "write:printify/normalized/v1/design-1.v1.png",
  ]);
  assert.deepEqual(uploadCalls, [
    "upload-url:design_design-1.v1.png:https://app.example.com/api/files/printify/normalized/v1/design-1.v1.png",
  ]);
  const normalized = await sharp(
    storage.files.get("printify/normalized/v1/design-1.v1.png"),
  ).metadata();
  assert.equal(normalized.width, 4200);
  assert.equal(normalized.height, 4800);
});

test("uploads a normalized low-resolution source so Printify performs provider validation", async () => {
  const source = await sharp({
    create: {
      width: 900,
      height: 900,
      channels: 4,
      background: { r: 20, g: 40, b: 60, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  const storage = new MemoryStorage([["originals/low-resolution.png", source]]);
  const uploadCalls: string[] = [];

  const result = await ensureVersionedPrintifyImage({
    client: clientWithUploads({ calls: uploadCalls, imageId: "provider-image-1" }),
    designId: "low-resolution",
    designStoragePath: "originals/low-resolution.png",
    storage,
    publicBaseUrl: "https://app.example.com",
  });

  assert.equal(result.imageId, "provider-image-1");
  assert.deepEqual(uploadCalls, [
    "upload-url:design_low-resolution.v1.png:https://app.example.com/api/files/printify/normalized/v1/low-resolution.v1.png",
  ]);
  const normalized = await sharp(
    storage.files.get("printify/normalized/v1/low-resolution.v1.png"),
  ).metadata();
  assert.equal(normalized.width, 4200);
  assert.equal(normalized.height, 4800);
  assert.equal(normalized.density, 300);
});

test("does not reuse a legacy image when normalization fails", async () => {
  const empty = await sharp({
    create: {
      width: 4200,
      height: 4800,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .png()
    .toBuffer();
  const storage = new MemoryStorage([["originals/empty.png", empty]]);
  const uploadCalls: string[] = [];

  await assert.rejects(
    () =>
      ensureVersionedPrintifyImage({
        client: clientWithUploads({ calls: uploadCalls }),
        designId: "empty-design",
        designStoragePath: "originals/empty.png",
        cachedImageId: "legacy-image",
        cachedAssetVersion: 0,
        storage,
      }),
    /no visible artwork/i,
  );
  assert.deepEqual(uploadCalls, []);
  assert.equal(storage.files.has("printify/normalized/v1/empty-design.v1.png"), false);
});

test("rejects an upload failure instead of returning the legacy image", async () => {
  const source = await validSource();
  const storage = new MemoryStorage([["originals/design-1.png", source]]);
  const uploadCalls: string[] = [];

  await assert.rejects(
    () =>
      ensureVersionedPrintifyImage({
        client: clientWithUploads({ calls: uploadCalls, error: new Error("upload failed") }),
        designId: "design-1",
        designStoragePath: "originals/design-1.png",
        cachedImageId: "legacy-image",
        cachedAssetVersion: 0,
        storage,
      }),
    /upload failed/i,
  );
  assert.deepEqual(uploadCalls, ["upload-base64:design_design-1.v1.png"]);
});
