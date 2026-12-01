import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

/** All table rows, including the migration journal, share one MVCC snapshot.
 * Sequence counters are not MVCC data: values observed after reading rows may
 * be ahead of the snapshot. Restoring must never lower them below restored IDs.
 */
export async function readBackupSnapshot(client, { expectedDatabase = "personnel", expectedUser = "personnel" } = {}) {
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const connection = await client.query("SELECT current_database() AS database, current_user AS username, inet_server_addr()::text AS server_address");
    const target = connection.rows[0];
    if (target.database !== expectedDatabase || expectedUser !== null && target.username !== expectedUser) {
      throw new Error("Подключение не соответствует ожидаемой базе и пользователю. Резервное копирование остановлено.");
    }
    const tableResult = await client.query(`SELECT table_schema, table_name FROM information_schema.tables
      WHERE table_schema IN ('public', 'drizzle') AND table_type = 'BASE TABLE' ORDER BY table_schema, table_name`);
    const publicTables = [], migrationTables = [];
    for (const { table_schema: schema, table_name: tableName } of tableResult.rows) {
      const columns = await client.query(`SELECT column_name, data_type, is_nullable
        FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`, [schema, tableName]);
      const rows = await client.query(`SELECT * FROM ${quoteIdentifier(schema)}.${quoteIdentifier(tableName)} ORDER BY 1`);
      const table = { name: tableName, columns: columns.rows, rows: rows.rows };
      (schema === "public" ? publicTables : migrationTables).push(table);
    }
    const sequences = await client.query(`SELECT schemaname AS schema, sequencename AS name, last_value AS value FROM pg_sequences
      WHERE schemaname IN ('public', 'drizzle') ORDER BY schemaname, sequencename`);
    const backup = {
      // Keep existing public tables/sequences compatible with v1 readers.
      format: "personnel-postgres-json-v1",
      createdAt: new Date().toISOString(),
      database: target.database,
      serverAddress: target.server_address,
      tables: publicTables,
      sequences: sequences.rows.filter(row => row.schema === "public").map(({ name, value }) => ({ name, value })),
      migrationSchema: {
        name: "drizzle",
        tables: migrationTables,
        sequences: sequences.rows.filter(row => row.schema === "drizzle").map(({ name, value }) => ({ name, value })),
      },
      snapshot: { isolation: "repeatable-read", readOnly: true },
      restoration: {
        dataOnly: true,
        requiresMatchingSchema: true,
        sequencePolicy: "Use at least the exported sequence value and the maximum restored identity value.",
        fullBackupTool: "pg_dump",
      },
    };
    await client.query("COMMIT");
    return backup;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function writeBackupFile(outputPath, backup) {
  await mkdir(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.tmp-${randomUUID()}`;
  try {
    const contents = JSON.stringify(backup, null, 2);
    await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (await readFile(temporaryPath, "utf8") !== contents) throw new Error("Не удалось проверить созданную резервную копию.");
    // Publish only a fully written, verified file; a failed export leaves the
    // previous destination intact and cannot be mistaken for a valid backup.
    await rename(temporaryPath, outputPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function sslConfiguration() {
  const mode = process.env.DATABASE_SSL ?? "disable";
  if (mode === "disable") return undefined;
  const certificate = process.env.DATABASE_CA_CERT?.replaceAll("\\n", "\n")
    ?? (process.env.DATABASE_CA_CERT_FILE ? await readFile(process.env.DATABASE_CA_CERT_FILE, "utf8") : undefined);
  if (mode === "verify-full" && !certificate) throw new Error("Для DATABASE_SSL=verify-full требуется корневой сертификат PostgreSQL.");
  return certificate ? { ca: certificate, rejectUnauthorized: true } : { rejectUnauthorized: false };
}

async function main() {
  const args = process.argv.slice(2);
  const allowRemote = args.includes("--allow-remote");
  const outputArgument = args.find(argument => argument !== "--allow-remote");
  const outputPath = resolve(outputArgument ?? `backups/personnel-${new Date().toISOString().replaceAll(/[:.]/g, "-")}.json`);
  const connectionUrl = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
  const host = connectionUrl?.hostname ?? process.env.PGHOST ?? "";
  const isLocal = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);
  if (!host) throw new Error("Не задан DATABASE_URL или PGHOST.");
  if (!isLocal && !allowRemote) throw new Error("Для резервного копирования удалённой базы передайте --allow-remote.");
  const pool = new pg.Pool({
    ...(connectionUrl ? { connectionString: process.env.DATABASE_URL } : {
      host: process.env.PGHOST, port: Number(process.env.PGPORT ?? 5432), user: process.env.PGUSER,
      password: process.env.PGPASSWORD, database: process.env.PGDATABASE ?? "personnel",
    }),
    ssl: await sslConfiguration(), max: 1,
  });
  let client;
  try {
    client = await pool.connect();
    const backup = await readBackupSnapshot(client);
    await writeBackupFile(outputPath, backup);
    console.log(JSON.stringify({ ok: true, outputPath, tableCount: backup.tables.length,
      rowCount: backup.tables.reduce((sum, table) => sum + table.rows.length, 0),
      migrationTableCount: backup.migrationSchema.tables.length, dataOnly: true,
    }, null, 2));
  } finally {
    client?.release();
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
