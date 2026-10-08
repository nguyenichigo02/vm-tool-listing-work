import { lstat, realpath, stat, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { LocalDiskStorage } from "@/lib/storage/local-disk";
import { isSafeStorageKey } from "./retention-policy";

export async function unlinkSafeStorageKey(
  storage: LocalDiskStorage,
  key: string,
): Promise<number> {
  if (!isSafeStorageKey(key)) throw new Error("UNSAFE_STORAGE_KEY");
  const absolute = await assertSafeExistingPath(storage, key).catch((error: unknown) => {
    if (isNotFound(error)) return null;
    throw error;
  });
  if (!absolute) return 0;
  const fileStat = await lstat(absolute);
  if (!fileStat.isFile()) throw new Error("STORAGE_KEY_NOT_A_FILE");
  try {
    await unlink(absolute);
    return fileStat.size;
  } catch (error) {
    if (isNotFound(error)) return 0;
    throw error;
  }
}

export async function assertSafeExistingPath(
  storage: LocalDiskStorage,
  key: string,
): Promise<string> {
  if (!isSafeStorageKey(key)) throw new Error("UNSAFE_STORAGE_KEY");
  const rootPath = await realpath(storage.resolvePath("."));
  const lexicalPath = resolve(rootPath, ...key.split("/"));
  const lexicalPathFromRoot = relative(rootPath, lexicalPath);
  if (
    !lexicalPathFromRoot ||
    lexicalPathFromRoot === ".." ||
    lexicalPathFromRoot.startsWith(`..${sep}`) ||
    isAbsolute(lexicalPathFromRoot)
  ) {
    throw new Error("STORAGE_PATH_OUTSIDE_UPLOAD_DIR");
  }

  let currentPath = rootPath;
  const pathParts = key.split("/");
  for (const [index, pathPart] of pathParts.entries()) {
    currentPath = resolve(currentPath, pathPart);
    const pathMetadata = await lstat(currentPath);
    if (pathMetadata.isSymbolicLink()) throw new Error("UNSAFE_STORAGE_PATH_SYMLINK");
    if (index < pathParts.length - 1 && !pathMetadata.isDirectory()) {
      throw new Error("STORAGE_PATH_NOT_DIRECTORY");
    }
  }

  const resolvedPath = await realpath(currentPath);
  const resolvedPathFromRoot = relative(rootPath, resolvedPath);
  if (
    !resolvedPathFromRoot ||
    resolvedPathFromRoot === ".." ||
    resolvedPathFromRoot.startsWith(`..${sep}`) ||
    isAbsolute(resolvedPathFromRoot)
  ) {
    throw new Error("STORAGE_PATH_OUTSIDE_UPLOAD_DIR");
  }
  const metadata = await stat(resolvedPath);
  if (!metadata.isFile() && !metadata.isDirectory()) {
    throw new Error("STORAGE_PATH_NOT_FILE_OR_DIRECTORY");
  }
  return resolvedPath;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
