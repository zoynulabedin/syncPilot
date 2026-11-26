/**
 * Runbook step after a database restore (WPAS-v2 section 4.7, docs/RUNBOOK.md): every
 * write since the backup would look real, so every pair that is not OFF pauses with
 * RESTORE and needs a store's numbers before it resumes. Writes nothing to Shopify.
 *
 *   npm run stock:after-restore
 */
import prisma from "../app/db.server";
import { pauseAllForRestore } from "../app/services/pair-controls.server";

try {
  const paused = await pauseAllForRestore();
  console.log(
    `Paused ${paused} pair(s). Each owner resumes with "Use store A's numbers" or "Use store B's numbers".`,
  );
} finally {
  await prisma.$disconnect();
}
