import { lstat, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Overrides for every Git command in a memory checkout. The checkout needs no hooks, symlinks, or submodules,
 * and each of those can reach files or run commands outside it.
 */
export const hardenedGitOptions: readonly string[] = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.symlinks=false",
  "-c", "submodule.recurse=false",
  "-c", "fetch.recurseSubmodules=false",
  "-c", "push.recurseSubmodules=no",
];

// Only settings that cannot run a command, load another file, or redirect a transfer. Git reads names case-insensitively
// and lists them in lowercase, except for subsections such as branch names.
const safeSettings: readonly RegExp[] = [
  /^core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode|longpaths|autocrlf|eol)$/,
  /^extensions\.(?:objectformat|refstorage)$/,
  /^remote\.origin\.(?:url|fetch)$/,
  /^branch\..+\.(?:remote|merge|rebase)$/s,
  /^user\.(?:name|email)$/,
  /^commit\.gpgsign$/,
  /^lfs\.repositoryformatversion$/,
  /^lfs\..+\.access$/s,
  /^gc\.auto$/,
  /^maintenance\.auto$/,
];

/** Accepts the output of `git config --file <path> --list -z`. */
export function hasOnlySafeGitSettings(listing: string): boolean {
  return listing.split("\0").filter((item) => item !== "").every((item) => {
    const separator = item.indexOf("\n");
    const name = separator < 0 ? item : item.slice(0, separator);
    const value = separator < 0 ? "" : item.slice(separator + 1);
    if (!safeSettings.some((pattern) => pattern.test(name))) return false;
    return name !== "remote.origin.url" || value.startsWith("https://");
  });
}

/** Checks that the checkout has its own Git directory and that it does not lead to other configuration. */
export async function hasSafeCheckoutLayout(checkoutPath: string): Promise<boolean> {
  try {
    const gitDirectory = join(checkoutPath, ".git");
    if (!(await lstat(checkoutPath)).isDirectory() || !(await lstat(gitDirectory)).isDirectory()) return false;
    return !(await readdir(gitDirectory)).some((name) => name.toLowerCase() === "commondir");
  } catch {
    return false;
  }
}

/** Searches the working tree for another repository, which Git would enter while it scans files. */
export async function hasNoNestedRepository(checkoutPath: string): Promise<boolean> {
  try {
    return await searchDirectory(checkoutPath, true);
  } catch {
    return false;
  }
}

async function searchDirectory(directory: string, isRoot = false): Promise<boolean> {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.name.toLowerCase() === ".git") {
      if (isRoot && item.name === ".git") continue;
      return false;
    }
    if (item.isSymbolicLink()) {
      const target = await stat(path).catch(() => undefined);
      if (target?.isDirectory()) return false;
    } else if (item.isDirectory() && !await searchDirectory(path)) {
      return false;
    }
  }
  return true;
}

/** Creates one directory level and refuses a symlink in its place. */
export async function ensureRealDirectory(path: string): Promise<void> {
  try {
    await mkdir(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  if (!(await lstat(path)).isDirectory()) throw new Error("A checkout path is not a real directory.");
}

/** Replaces the directory entry instead of writing through an existing symlink. */
export async function replaceFile(path: string, content: string): Promise<void> {
  await rm(path, { force: true });
  await writeFile(path, content, { encoding: "utf8", flag: "wx" });
}