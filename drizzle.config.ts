import { defineConfig } from "drizzle-kit";

// Only `generate` is used: it needs no database. Migrations are applied by db/migrate.ts.
export default defineConfig({
  dialect: "postgresql",
  schema: "./db/schema.ts",
  out: "./db/migrations",
});
