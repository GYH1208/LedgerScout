import assert from 'node:assert/strict';
import { readFile, rename, symlink } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Keep valid bytes reachable through a link, even on Windows without symlink privileges. */
export async function redirectThroughLink(file: string, target: string) {
  const original = await readFile(file);
  await rename(file, target);
  try {
    await symlink(target, file, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    // A directory junction redirects the same lookup without requiring Developer Mode.
    await rename(target, file);
    const parent = dirname(file);
    await rename(parent, target);
    await symlink(target, parent, 'junction');
  }
  assert.deepEqual(await readFile(file), original);
}
