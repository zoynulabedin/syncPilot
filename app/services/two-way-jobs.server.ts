/**
 * Every two-way sync job handler, registered on import into sync-engine's jobHandlers
 * (WPAS-v2 section 6). The worker imports this, so an operation queued by the web
 * process always finds its handler: the passes and sweeps (package 3), the first copy,
 * new products, publishing and media polls, and the switch-on preview (package 4).
 */
import "./product-scheduler.server";
import "./switch-on.server";

export { jobHandlers } from "./sync-engine.server";
