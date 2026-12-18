import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalBackup, verifyLocalBackup, localBackupStatus } from './local-backup.mjs';

// Only the installed runtime may supply the data location. No user paths, SQL,
// arbitrary command switches, raw log output or secrets cross this boundary.
const [operation] = process.argv.slice(2);
const resourcesRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataRoot = process.env.ZHIXU_BACKUP_PROFILE;
const databasePort = Number(process.env.ZHIXU_BACKUP_PORT);
try {
  if (!dataRoot || !path.isAbsolute(dataRoot) || !Number.isInteger(databasePort) || databasePort < 1 || databasePort > 65535 || process.argv.length !== 3) throw Error('local_backup_config');
  const run = operation === 'create' ? createLocalBackup : operation === 'verify' ? verifyLocalBackup : operation === 'status' ? localBackupStatus : null;
  if (!run) throw Error('local_backup_config');
  const { latest, legacyCount } = await run({ resourcesRoot, dataRoot, databasePort });
  process.stdout.write(JSON.stringify({ latest, legacyCount }));
} catch (e) {
  const error = /^local_backup_[a-z_]{1,40}$/.test(e?.message) ? e.message : 'local_backup_failed';
  process.stdout.write(JSON.stringify({ error }));
}
