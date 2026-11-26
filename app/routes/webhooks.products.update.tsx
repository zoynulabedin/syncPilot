import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { recordVerifiedWebhook } from "../services/webhook-inbox.server";
import { productDeliveryHashes } from "../domain/catalog-hash";
import { productGidFrom, signedUpdatedAt } from "../domain/webhook-body";

export const action = async ({ request }: ActionFunctionArgs) => {
  const webhook = await authenticate.webhook(request, [
    "PRODUCTS_CREATE",
    "PRODUCTS_UPDATE",
    "PRODUCTS_DELETE",
  ]);
  const { shop, topic, payload } = webhook;
  // The body is never stored: only the product's GID, its signed time and two hashes,
  // which let intake tell a sale from an edit. A delete's body is only `{id}`.
  const hashes =
    topic === "PRODUCTS_DELETE"
      ? { catalogHash: null, stockHash: null }
      : productDeliveryHashes(payload);
  await recordVerifiedWebhook(request, shop, topic, productGidFrom(payload), {
    eventId: webhook.eventId,
    triggeredAt: webhook.triggeredAt,
    signedUpdatedAt: signedUpdatedAt(payload),
    ...hashes,
  });
  return new Response(null, { status: 200 });
};
