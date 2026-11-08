import type { LoginError } from "@shopify/shopify-app-react-router/server";
import { LoginErrorType } from "@shopify/shopify-app-react-router/server";
import { UNSERVED_STORE } from "../../services/admin-auth.server";

interface LoginErrorMessage {
  shop?: string;
}

export function loginErrorMessage(
  loginErrors: LoginError | { shop: typeof UNSERVED_STORE },
): LoginErrorMessage {
  if (loginErrors?.shop === LoginErrorType.MissingShop) {
    return { shop: "Enter your store domain to continue." };
  } else if (loginErrors?.shop === LoginErrorType.InvalidShop) {
    return {
      shop: "That is not a Shopify store domain. It should end in .myshopify.com.",
    };
  } else if (loginErrors?.shop === UNSERVED_STORE) {
    return {
      shop: "SyncPilot is not set up for this store. Check the domain, or ask whoever runs SyncPilot for you to add the store.",
    };
  }

  return {};
}
