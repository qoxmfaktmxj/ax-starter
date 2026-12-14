import { PgBoss } from "pg-boss";

const boss = new PgBoss({
  connectionString: process.env.DATABASE_URL!,
  schema: "pgboss",
  max: 2,
});
try {
  await boss.start();
  await boss.createQueue("employee-export", {
    retryLimit: 3,
    retryDelay: 5,
    retryBackoff: true,
  });
} finally {
  await boss.stop();
}
console.log("Queue setup complete");
