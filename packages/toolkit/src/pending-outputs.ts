import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { HarnessPaths } from "./paths.js";
import { listFilesRecursively } from "./repository.js";
import {
  ensureParentDir,
  isNotFoundError,
  normalizeRelativePath,
  readOutput,
  sha256,
  workspacePathStat,
  writeFileAtomic,
} from "./utils.js";

const pendingRoot = ".harness/.pending-outputs";
const marker = pendingRoot + "/.gitignore";
const markerContent = "# Temporary harness output receipts\n*\n";

async function receiptDirectoryExists(paths: HarnessPaths) {
  const contents = await readOutput(paths.root, marker);
  if (!contents) return false;
  if (contents.toString() !== markerContent) throw new Error("Unrecognized harness receipt directory: " + pendingRoot);
  return true;
}

async function pendingReceipts(paths: HarnessPaths) {
  if (!(await receiptDirectoryExists(paths))) return [];
  return (await listFilesRecursively(path.join(paths.root, pendingRoot))).filter((file) =>
    /^[a-f0-9]{64}\.[a-f0-9-]{36}$/u.test(path.basename(file)),
  );
}

// Preserve the inode as well as the hash until the applied lock has been committed.
// An unrelated file that happens to contain identical bytes is still unmanaged.
export async function recordPendingOutput(paths: HarnessPaths, output: string, bytes: Buffer, temp: string) {
  if (!(await receiptDirectoryExists(paths))) await writeFileAtomic(path.join(paths.root, marker), markerContent, true);

  const relative = path.posix.join(pendingRoot, normalizeRelativePath(output), sha256(bytes) + "." + randomUUID());
  await workspacePathStat(paths.root, relative);
  const receipt = path.join(paths.root, relative);
  await ensureParentDir(receipt);
  await fs.link(temp, receipt);
}

export async function readPendingOutputs(paths: HarnessPaths): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (const receipt of await pendingReceipts(paths)) {
    const relative = normalizeRelativePath(path.relative(path.join(paths.root, pendingRoot), path.dirname(receipt)));
    try {
      const actual = await fs.lstat(path.join(paths.root, relative), { bigint: true });
      const saved = await fs.lstat(receipt, { bigint: true });
      if (actual.isFile() && actual.ino === saved.ino && actual.dev === saved.dev)
        hashes.set(relative, path.basename(receipt).slice(0, 64));
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
  }
  return hashes;
}

export async function clearPendingOutputs(paths: HarnessPaths) {
  // The marker is self-ignoring. Preserve unrelated files beside the receipts.
  for (const receipt of await pendingReceipts(paths)) {
    await fs.unlink(receipt);
    let dir = path.dirname(receipt);
    const root = path.join(paths.root, pendingRoot);
    while (dir !== root) {
      try {
        await fs.rmdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY" || (error as NodeJS.ErrnoException).code === "EEXIST")
          break;
        throw error;
      }
      dir = path.dirname(dir);
    }
  }
}
