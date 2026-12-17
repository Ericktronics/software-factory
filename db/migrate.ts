// Applies db/migrations with drizzle. Runs inside the `migrate` compose service, because the
// database has no published port: `docker compose run --rm migrate [up|status]`.
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const folder = new URL("./migrations", import.meta.url).pathname;
const cmd = process.argv[2] ?? "up";
if (cmd !== "up" && cmd !== "status") {
  console.error(`usage: migrate [up|status] (got "${cmd}"; drizzle has no down)`);
  process.exit(2);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  if (cmd === "up") await migrate(drizzle(client), { migrationsFolder: folder });
  const journal: { entries: { tag: string; when: number }[] } = JSON.parse(
    readFileSync(`${folder}/meta/_journal.json`, "utf8"),
  );
  const done = await client
    .query("select created_at from drizzle.__drizzle_migrations")
    .then((r) => new Set(r.rows.map((x) => Number(x.created_at))))
    .catch(() => new Set<number>()); // the table does not exist before the first `up`
  for (const e of journal.entries) console.log(`${done.has(e.when) ? "[x]" : "[ ]"} ${e.tag}`);
} finally {
  await client.end();
}
