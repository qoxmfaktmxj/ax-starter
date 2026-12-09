import { seedBusinessFixtures } from "./business-fixtures";
import { pool } from "../packages/server/db";
try {
  await seedBusinessFixtures();
  console.log("ERP 가상 계정 및 계정과목 준비 완료");
} finally {
  await pool.end();
}
