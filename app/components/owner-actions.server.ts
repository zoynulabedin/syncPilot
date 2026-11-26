import { DomainError } from "../domain/guards";
import type { Actor } from "../services/authorization.server";
import {
  deleteMapping,
  resolveConflict,
  retryJob,
} from "../services/control-plane.server";
import {
  approveDeleteDirection,
  deleteNow,
  deleteVariantNow,
  keepProduct,
  keepVariant,
  letDeletesThrough,
  restoreHeldDeletes,
  withdrawDeleteDirection,
} from "../services/delete-flow.server";
import {
  pairMediaByPosition,
  retryMedia,
  skipMedia,
} from "../services/media-actions.server";
import {
  ignoreNewProducts,
  letNewProductsThrough,
  skipRejectedField,
  tryFieldAgain,
} from "../services/needs-a-look-actions.server";
import {
  pausePair,
  resumePair,
  syncNow,
  turnOffPair,
} from "../services/pair-controls.server";
import {
  letGuardThrough,
  resumeProduct,
  syncThisProduct,
  undoGuardHold,
} from "../services/product-actions.server";
import {
  acceptStock,
  answerStockWrite,
  checkStockNow,
  clearStockStop,
  leaveBothInvalid,
  rebaselineStockKey,
  rejectStock,
  retryStock,
  setBothStock,
  switchPairToClamp,
} from "../services/stock-actions.server";
import { resolveCopyHold, retryFailed } from "../services/switch-on.server";
// Not a React hook: package 5's "Use store A's" service, named apart for the hooks lint.
import { useStoreStructure as chooseStructure } from "../services/variant-pass.server";
import { textField } from "./actions.server";

/**
 * The owner's choices on the dashboard and Needs a look (WPAS-v2 sections 9 and 11),
 * each mapped to the service that makes it. The services check the owner, the
 * workspace and every id; the route has already checked the form's origin. Returns
 * null for an intent this does not know.
 */
export async function runOwnerAction(
  actor: Actor,
  form: FormData,
): Promise<{ success: string } | null> {
  const intent = textField(form, "intent");
  const field = (name: string) => textField(form, name);
  const keySide = () => ({ keyId: field("keyId"), side: field("side") });
  const guard = () => ({ kind: field("kind"), side: field("side") });
  switch (intent) {
    // ---- the pair ----
    case "pause":
      await pausePair(actor);
      return {
        success:
          "Paused. Nothing new is written until you resume. Change stock in one store only while paused.",
      };
    case "resume": {
      const choice = field("stockNumbers");
      const result = await resumePair(
        actor,
        choice ? { stockNumbers: choice } : {},
      );
      return {
        success: result.rebaselined
          ? `Resumed. ${result.rebaselined} stock items take the chosen store's numbers.`
          : "Resumed. Changes made while paused are caught up now.",
      };
    }
    case "sync-now":
      await syncNow(actor);
      return {
        success:
          "Manual sync started: both stores are read and every difference is written, for up to 6 hours.",
      };
    case "turn-off": {
      const result = await turnOffPair(actor);
      return {
        success: `Turned off: ${result.links} links and ${result.keys} stock items stopped. Nothing was changed in either store.`,
      };
    }
    case "retry-failed": {
      const { retried } = await retryFailed(actor);
      return { success: `${retried} products are being copied again.` };
    }
    // ---- stock (4.5) ----
    case "stock-accept":
      await acceptStock(actor, keySide());
      return { success: "Accepted: the change goes to both stores." };
    case "stock-reject":
      await rejectStock(actor, keySide());
      return {
        success:
          "Rejected: the store is put back, counting orders taken since.",
      };
    case "stock-accept-all":
    case "stock-reject-all": {
      const items = form
        .getAll("item")
        .map(String)
        .map((item) => {
          const [keyId, side] = item.split(":");
          return { keyId, side };
        });
      const decide = intent === "stock-accept-all" ? acceptStock : rejectStock;
      const { decided } = await decide(actor, { items });
      return {
        success: `${decided} held changes ${intent === "stock-accept-all" ? "accepted" : "rejected"}.`,
      };
    }
    case "stock-set-both": {
      const raw = field("quantity");
      const { agreed } = await setBothStock(actor, {
        keyId: field("keyId"),
        quantity: raw === "" ? Number.NaN : Number(raw),
      });
      return { success: `Both stores are set to ${agreed}.` };
    }
    case "stock-leave":
      await leaveBothInvalid(actor, { conflictId: field("conflictId") });
      return { success: "Left as it is." };
    case "stock-landed":
    case "stock-not-landed":
      await answerStockWrite(actor, {
        ...keySide(),
        landed: intent === "stock-landed",
      });
      return { success: "Answer recorded. The item is read again now." };
    case "stock-rebaseline":
      await rebaselineStockKey(actor, {
        keyId: field("keyId"),
        winner: field("winner"),
      });
      return {
        success: "Re-baselined: both stores take the chosen store's number.",
      };
    case "stock-retry": {
      const side = field("side");
      await retryStock(actor, {
        keyId: field("keyId"),
        ...(side ? { side } : {}),
      });
      return { success: "Retrying now." };
    }
    case "stock-check":
      await checkStockNow(actor, { keyId: field("keyId") });
      return { success: "Both stores are read again now." };
    case "stock-clamp":
      await switchPairToClamp(actor, { opId: field("opId") });
      return {
        success:
          "This pair now shows 0 instead of a negative number, and keeps the debt.",
      };
    case "stock-stop-real":
    case "stock-stop-put-back":
      await clearStockStop(actor, {
        choice: intent === "stock-stop-real" ? "REAL" : "PUT_BACK",
      });
      return {
        success:
          intent === "stock-stop-real"
            ? "Counted: the edits go to both stores."
            : "The edited store is put back at its next read, orders counted.",
      };
    // ---- the product guard (section 11) ----
    case "guard-let-through": {
      const input = guard();
      if (input.kind === "NEW_PRODUCTS") {
        const { copies, products } = await letNewProductsThrough(actor, {
          side: input.side,
        });
        return {
          success: `Let through: ${copies + products} products are copied now.`,
        };
      }
      // Package 7's own Let these through: the waiting deletes run at their due times.
      if (input.kind === "PRODUCT_DELETES") {
        const { links } = await letDeletesThrough(actor, { side: input.side });
        return {
          success: `Let through: ${links} waiting deletes run at their due times.`,
        };
      }
      const { links } = await letGuardThrough(actor, input);
      return { success: `Let through: ${links} products sync now.` };
    }
    case "guard-undo": {
      const { links } = await undoGuardHold(actor, guard());
      return {
        success: `Undo: the other store's values are written back to ${links} products.`,
      };
    }
    case "guard-ignore": {
      const input = guard();
      if (input.kind !== "NEW_PRODUCTS")
        throw new DomainError(
          "ACTION_INVALID",
          "Ignore applies only to new products.",
          409,
        );
      const { links, products } = await ignoreNewProducts(actor, {
        side: input.side,
      });
      return {
        success: `Ignored: ${links + products} products are not copied.`,
      };
    }
    case "guard-restore": {
      // Restore applies Keep it to each held delete (5.5 stage 2, section 11).
      const input = guard();
      if (input.kind !== "PRODUCT_DELETES")
        throw new DomainError(
          "ACTION_INVALID",
          "Restore applies only to product deletes.",
          409,
        );
      const { restored } = await restoreHeldDeletes(actor, { side: input.side });
      return {
        success: `Restored: ${restored} products are copied back into the store that deleted them.`,
      };
    }
    // ---- deletes (package 7, 5.5 and section 9) ----
    case "delete-now":
      await deleteNow(actor, { linkId: field("linkId") });
      return { success: "Queued: this product is deleted now, after a fresh read." };
    case "keep-it":
      await keepProduct(actor, { linkId: field("linkId") });
      return {
        success: "Kept: the product is copied back into the store that deleted it.",
      };
    case "variant-delete-now":
      await deleteVariantNow(actor, { rowId: field("rowId") });
      return { success: "Queued: this variant is removed now, after a fresh read." };
    case "variant-keep":
      await keepVariant(actor, { rowId: field("rowId") });
      return {
        success: "Kept: the variant is created again in the store that removed it.",
      };
    case "delete-approve":
      await approveDeleteDirection(actor, { direction: field("direction") });
      return {
        success:
          "Approved. Deletes seen from now on in that direction can run; a delete already held still waits for Delete now.",
      };
    case "delete-withdraw":
      await withdrawDeleteDirection(actor, { direction: field("direction") });
      return {
        success: "Withdrawn. Deletes in that direction now wait for Delete now.",
      };
    // ---- variants and images (packages 5 and 6) ----
    case "structure-use":
      await chooseStructure(actor, { linkId: field("linkId"), use: field("use") });
      return {
        success:
          "Queued: the other store takes this store's options and variants at the next pass.",
      };
    case "media-pair":
      await pairMediaByPosition(actor, { conflictId: field("conflictId") });
      return { success: "Paired by position." };
    case "media-skip":
      await skipMedia(actor, { conflictId: field("conflictId") });
      return { success: "Skipped: these images stay as they are and are not synced." };
    case "media-retry":
      await retryMedia(actor, { conflictId: field("conflictId") });
      return { success: "Retrying: the image is checked again now." };
    // ---- products ----
    case "product-sync":
      await syncThisProduct(actor, { linkId: field("linkId") });
      return {
        success:
          "This product and its stock are read in both stores and synced now.",
      };
    case "product-stop":
      await deleteMapping(actor, { kind: "PRODUCT", id: field("linkId") });
      return {
        success:
          "Stopped syncing this product. Nothing was changed in either store.",
      };
    case "product-resume":
      await resumeProduct(actor, { linkId: field("linkId") });
      return { success: "This product syncs again." };
    case "copy-hold": {
      const action = field("action");
      await resolveCopyHold(actor, { conflictId: field("conflictId"), action });
      return {
        success:
          action === "LEAVE_IT" ? "Left alone." : "Queued: it is copied now.",
      };
    }
    case "field-try-again":
      await tryFieldAgain(actor, { conflictId: field("conflictId") });
      return { success: "The value is written again at the next pass." };
    case "field-skip":
      await skipRejectedField(actor, { conflictId: field("conflictId") });
      return {
        success: "Skipped until either store changes that value.",
      };
    // ---- the old exact-plan path, still used by pairs whose automation is OFF ----
    case "conflict-keep":
    case "conflict-retry": {
      const resolution = intent === "conflict-keep" ? "KEEP_TARGET" : "RETRY";
      await resolveConflict(actor, { id: field("id"), resolution });
      return {
        success:
          resolution === "RETRY"
            ? "Decision recorded. Correct the cause and create a fresh dry-run plan; no old write approval is replayed."
            : "Decision recorded. The destination value is kept; no Shopify change was made.",
      };
    }
    case "job-retry":
      await retryJob(actor, field("id"));
      return { success: "The job is queued again." };
    default:
      return null;
  }
}
