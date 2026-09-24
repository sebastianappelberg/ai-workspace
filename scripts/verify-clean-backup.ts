import { verifyCleanBackup } from "../server/clean-backup.ts";
const archive = process.argv[2];
if (!archive || process.argv.length !== 3)
  throw new Error("Usage: verify-clean-backup.ts BACKUP.tar.gz");
console.log(JSON.stringify(verifyCleanBackup(archive)));
