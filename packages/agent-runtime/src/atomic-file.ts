import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function replaceFile(temporary: string, path: string) {
  // On Windows a concurrent checkpoint reader can briefly block replacement.
  // Keep the old snapshot in place throughout the retries.
  for (let wait = 5; ; wait *= 2) {
    try {
      return await rename(temporary, path);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (process.platform !== 'win32' || wait > 80 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
      await delay(wait);
    }
  }
}

export async function atomicText(path: string, text: string, options: { sync?: boolean; mode?: number } = {}) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', options.mode);
  try {
    try {
      await file.writeFile(text);
      if (options.sync) await file.sync();
    } finally {
      await file.close();
    }
    await replaceFile(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }

  // Windows cannot fsync a directory handle. The file itself was synced before rename.
  if (options.sync && process.platform !== 'win32') {
    const directory = await open(dirname(path), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}
