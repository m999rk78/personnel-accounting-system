import { resolve } from "node:path";
import pg from "pg";
import { readBackupSnapshot, writeBackupFile } from "./backup-postgres.mjs";

const outputPath = resolve(process.argv[2] ?? `backups/personnel-${new Date().toISOString().replaceAll(/[:.]/g, "-")}.json`);
const connectionUrl = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
if (!connectionUrl || !["localhost", "127.0.0.1", "[::1]", "::1"].includes(connectionUrl.hostname)) {
  throw new Error("Резервная копия разрешена только при подключении к локальной базе через DATABASE_URL.");
}
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
let client;
try {
  client = await pool.connect();
  // Local development has historically allowed any local database owner.
  const backup = await readBackupSnapshot(client, { expectedUser: null });
  await writeBackupFile(outputPath, backup);
  console.log(JSON.stringify({
    ok: true, outputPath, tableCount: backup.tables.length,
    rowCount: backup.tables.reduce((sum, table) => sum + table.rows.length, 0),
    migrationTableCount: backup.migrationSchema.tables.length, dataOnly: true,
  }, null, 2));
} finally {
  client?.release();
  await pool.end();
}
