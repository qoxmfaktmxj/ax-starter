import {
  boss,
  deletePendingFiles,
  dispatchPendingExports,
  startExportWorker,
} from "../../packages/server/jobs/queue";
import { pool } from "../../packages/server/db";
import { logger } from "../../packages/server/logger";
import { pruneExpiredChat } from "../../packages/server/chat/service";
import { applyDueReorganizations } from "../../packages/server/org-master/reorganization";
import { startChatGateway } from "./chat-gateway";

let stopping = false;
let busy = false;
let nextChatCleanup = 0;
let nextReorganization = 0;
await startExportWorker();
const stopChatGateway = await startChatGateway();

async function tick() {
  if (stopping || busy) return;
  busy = true;
  try {
    await dispatchPendingExports();
    await deletePendingFiles();
    if (Date.now() >= nextChatCleanup) {
      const removed = await pruneExpiredChat();
      nextChatCleanup = Date.now() + (removed === 1000 ? 5000 : 60000);
    }
    if (Date.now() >= nextReorganization) {
      await applyDueReorganizations();
      nextReorganization = Date.now() + 60000;
    }
  } catch (error) {
    logger.error(
      { errorType: error instanceof Error ? error.name : "unknown" },
      "worker_tick_failed",
    );
  } finally {
    busy = false;
  }
}

await tick();
const timer = setInterval(() => void tick(), 5000);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await stopChatGateway();
  await boss.stop({ graceful: true, timeout: 30000 });
  await pool.end();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
