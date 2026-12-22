import { DatabaseSync } from 'node:sqlite';
import {
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  chmodSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
/** Snapshot the committed WAL view and referenced immutable runtime trees before migration. */
export function backupBeforeMigration(db: DatabaseSync, path: string): void {
  const version = db.prepare('PRAGMA user_version').get()!.user_version as number;
  const base = dirname(path),
    target = join(base, 'backups', `schema${version}_${randomUUID()}`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  db.prepare('VACUUM INTO ?').run(join(target, 'web.sqlite'));
  chmodSync(join(target, 'web.sqlite'), 0o600);
  const snapshot = new DatabaseSync(join(target, 'web.sqlite'));
  try {
    snapshot.prepare("DELETE FROM meta WHERE key='owner'").run();
  } finally {
    snapshot.close();
  }
  if (version < 3)
    copyFileSync(join(target, 'web.sqlite'), join(base, `web-before-v3-${randomUUID()}.sqlite`));
  const manifest: { path: string; hash: string }[] = [];
  let bytes = 0,
    count = 0;
  const copy = (parts: string[]) => {
    const from = join(base, ...parts),
      to = join(target, ...parts);
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) throw Error('Backup refuses symlinks');
    if (stat.isDirectory()) {
      mkdirSync(to, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(from)) {
        if (name === '.' || name === '..' || !/^[a-zA-Z0-9_.-]+$/.test(name))
          throw Error('Unsafe backup path');
        copy([...parts, name]);
      }
    } else {
      if (!stat.isFile() || stat.size > 16_000_000 || (bytes += stat.size) > 512_000_000 || ++count > 10000)
        throw Error('Backup resource limit');
      copyFileSync(from, to);
      chmodSync(to, 0o600);
      manifest.push({
        path: parts.join('/'),
        hash: createHash('sha256').update(readFileSync(to)).digest('hex'),
      });
    }
  };
  for (const row of db.prepare('SELECT DISTINCT session_id FROM jobs').all()) {
    const id = String(row.session_id);
    if (!/^s_[a-zA-Z0-9_-]{1,78}$/.test(id)) throw Error('Unsafe session backup');
    for (const parts of [[id], ['research', id]]) {
      if (parts.length === 2) {
        try {
          const root = lstatSync(join(base, 'research'));
          if (!root.isDirectory() || root.isSymbolicLink()) throw Error('Invalid research root');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw e;
        }
      }
      try {
        lstatSync(join(base, ...parts));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw e;
      }
      copy(parts);
    }
  }
  writeFileSync(join(target, 'manifest.json'), JSON.stringify({ version: 1, files: manifest }), {
    mode: 0o600,
  });
}
