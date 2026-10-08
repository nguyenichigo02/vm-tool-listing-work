import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalDiskStorage } from "@/lib/storage/local-disk";
import { assertSafeExistingPath, unlinkSafeStorageKey } from "./retention-storage";

describe("listing asset retention storage safety", () => {
  it("rejects symlinks and only unlinks regular files under the upload root", async () => {
    const uploadRoot = await mkdtemp(join(tmpdir(), "listing-retention-upload-"));
    const externalRoot = await mkdtemp(join(tmpdir(), "listing-retention-external-"));
    const storage = new LocalDiskStorage(uploadRoot);

    try {
      await mkdir(join(uploadRoot, "design"));
      const ownedPath = join(uploadRoot, "design", "owned.webp");
      const externalPath = join(externalRoot, "protected.webp");
      await writeFile(ownedPath, "owned");
      await writeFile(externalPath, "protected");
      await symlink(ownedPath, join(uploadRoot, "design", "internal-link.webp"));
      await symlink(externalPath, join(uploadRoot, "design", "external-link.webp"));

      expect(await assertSafeExistingPath(storage, "design/owned.webp")).toBe(
        await realpath(ownedPath),
      );
      await expect(assertSafeExistingPath(storage, "design/internal-link.webp")).rejects.toThrow(
        "UNSAFE_STORAGE_PATH_SYMLINK",
      );
      await expect(unlinkSafeStorageKey(storage, "design/external-link.webp")).rejects.toThrow(
        "UNSAFE_STORAGE_PATH_SYMLINK",
      );
      expect(await readFile(externalPath, "utf8")).toBe("protected");
      expect(await unlinkSafeStorageKey(storage, "design/owned.webp")).toBe(5);
      await expect(readFile(ownedPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.all([
        rm(uploadRoot, { recursive: true, force: true }),
        rm(externalRoot, { recursive: true, force: true }),
      ]);
    }
  });
});
