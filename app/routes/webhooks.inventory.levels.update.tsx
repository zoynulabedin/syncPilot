import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { recordVerifiedWebhook } from "../services/webhook-inbox.server";
import { inventoryLevelFrom, signedUpdatedAt } from "../domain/webhook-body";

export const action = async ({ request }: ActionFunctionArgs) => {
  const webhook = await authenticate.webhook(request, [
    "INVENTORY_LEVELS_UPDATE",
  ]);
  const { shop, topic, payload } = webhook;
  // The item and location as GIDs, and the signed updated_at. The delivered
  // `available` is discarded on purpose: a stale 98 after 97 must never look like a
  // restock, so a delivery only says "go and look".
  const { itemGid, locationGid } = inventoryLevelFrom(payload);
  await recordVerifiedWebhook(request, shop, topic, itemGid, {
    eventId: webhook.eventId,
    triggeredAt: webhook.triggeredAt,
    locationGid,
    signedUpdatedAt: signedUpdatedAt(payload),
  });
  return new Response(null, { status: 200 });
};
