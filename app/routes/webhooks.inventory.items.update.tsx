import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { recordVerifiedWebhook } from "../services/webhook-inbox.server";
import { inventoryItemGidFrom, signedUpdatedAt } from "../domain/webhook-body";

/**
 * inventory_items/update: tracked, requires_shipping and weight have no other signal,
 * so intake signals the item's stock and marks its product dirty. Only the item's GID
 * and the signed time are kept.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const webhook = await authenticate.webhook(request, [
    "INVENTORY_ITEMS_UPDATE",
  ]);
  const { shop, topic, payload } = webhook;
  await recordVerifiedWebhook(
    request,
    shop,
    topic,
    inventoryItemGidFrom(payload),
    {
      eventId: webhook.eventId,
      triggeredAt: webhook.triggeredAt,
      signedUpdatedAt: signedUpdatedAt(payload),
    },
  );
  return new Response(null, { status: 200 });
};
