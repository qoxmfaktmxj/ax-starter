import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db, pool } from "../packages/server/db";

try {
  await migrate(db, { migrationsFolder: "./db/migrations" });
  console.log("Migration complete");
} finally {
  await pool.end();
}
