import { constants, type Stats } from "node:fs";
import { open } from "node:fs/promises";

// Windows lacks these flags; links and special files are rejected there by lstat instead.
const nonBlockingNoFollow = (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

/**
 * Reads a regular file previously checked with `lstat`/`stat`, allocating at most `maxBytes + 1`
 * bytes. Returns undefined when the file is replaced, exceeds the cap, or changes during the read.
 */
export async function readBoundedFile(fullPath: string, maxBytes: number, expected: Stats): Promise<Buffer | undefined> {
  const handle = await open(fullPath, constants.O_RDONLY | nonBlockingNoFollow);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > maxBytes ||
      (expected.ino !== 0 && before.ino !== expected.ino) || before.dev !== expected.dev) return undefined;
    // Read at most cap + 1 bytes so a file growing after stat cannot force an unbounded read.
    const limit = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < limit.length) {
      const { bytesRead } = await handle.read(limit, length, limit.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length > maxBytes || length !== after.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      return undefined;
    }
    return limit.subarray(0, length);
  } finally {
    await handle.close();
  }
}
