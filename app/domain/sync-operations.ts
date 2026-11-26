/** Contract checked against Shopify Admin GraphQL 2026-10. See docs/SHOPIFY_CONTRACTS.md. */
export const SHOP_QUERY = `#graphql
  query SyncPilotShop { shop { id currencyCode } }
`;
export const INSTALLATION_CHECK_QUERY = `#graphql
  query SyncPilotInstallationCheck {
    shop { id myshopifyDomain currencyCode }
    currentAppInstallation { accessScopes { handle } }
  }
`;
export const PRODUCTS_QUERY = `#graphql
  query SyncPilotProducts($after: String) {
    products(first: 100, after: $after, sortKey: ID) {
      nodes { id title status handle descriptionHtml vendor productType tags updatedAt seo { title description } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;
export const VARIANTS_QUERY = `#graphql
  query SyncPilotVariants($after: String) {
    productVariants(first: 100, after: $after, sortKey: ID) {
      nodes { id sku barcodes(first: 1) { nodes { value } } price compareAtPrice taxable inventoryPolicy selectedOptions { name value } product { id } inventoryItem { id tracked } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;
export const LOCATIONS_QUERY = `#graphql
  query SyncPilotLocations($after: String) {
    locations(first: 100, after: $after, includeInactive: true) {
      nodes { id name isActive }
      pageInfo { hasNextPage endCursor }
    }
  }
`;
export const INVENTORY_QUERY = `#graphql
  query SyncPilotInventoryLevels($id: ID!, $after: String) {
    inventoryItem(id: $id) { id tracked inventoryLevels(first: 100, after: $after) {
      nodes { location { id } quantities(names: ["available"]) { name quantity } }
      pageInfo { hasNextPage endCursor }
    } }
  }
`;
export const RESOURCES_QUERY = `#graphql
  query SyncPilotResources($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product { id title status handle descriptionHtml vendor productType tags updatedAt seo { title description } }
      ... on ProductVariant { id sku barcodes(first: 1) { nodes { value } } price compareAtPrice taxable inventoryPolicy selectedOptions { name value } product { id } inventoryItem { id tracked } }
      ... on Location { id name isActive }
    }
  }
`;
export const INVENTORY_LEVEL_QUERY = `#graphql
  query SyncPilotInventoryLevel($id: ID!, $locationId: ID!) {
    inventoryItem(id: $id) { id tracked inventoryLevel(locationId: $locationId) {
      location { id isActive } quantities(names: ["available"]) { name quantity }
    } }
  }
`;
export const PRODUCT_UPDATE = `#graphql
  mutation SyncPilotProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) { product { id } userErrors { field message } }
  }
`;
export const VARIANT_UPDATE = `#graphql
  mutation SyncPilotVariantUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: false) {
      productVariants { id price compareAtPrice } userErrors { field message }
    }
  }
`;
export const INVENTORY_SET = `#graphql
  mutation SyncPilotInventorySet($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup { referenceDocumentUri changes { name delta quantityAfterChange } }
      userErrors { code field message }
    }
  }
`;

// ---- Two-way sync (docs/design/WPAS-v2.md, Appendix A), as validated there ----

/** Up to 100 items at one location: tracked, level, available and committed. */
export const STOCK_READ_QUERY = `#graphql
  query SyncPilotStockRead($itemIds: [ID!]!, $locationId: ID!) {
    nodes(ids: $itemIds) {
      id
      ... on InventoryItem {
        tracked
        updatedAt
        inventoryLevel(locationId: $locationId, includeInactive: true) {
          id
          isActive
          updatedAt
          location { id isActive }
          quantities(names: ["available", "committed"]) { name quantity updatedAt }
        }
      }
    }
  }
`;
/** One product's variants, a page at a time; pages near 50 keep it under 1000 points. */
export const PRODUCT_VARIANTS_QUERY = `#graphql
  query SyncPilotProductVariants($id: ID!, $first: Int!, $after: String) {
    product(id: $id) {
      id
      variants(first: $first, after: $after) {
        nodes {
          id
          title
          sku
          barcodes(first: 5) { nodes { value type } pageInfo { hasNextPage } }
          price
          compareAtPrice
          taxable
          inventoryPolicy
          position
          updatedAt
          requiresComponents
          selectedOptions { name value optionValue { id } }
          media(first: 1) { nodes { id } }
          inventoryItem { id tracked requiresShipping updatedAt unitCost { amount } countryCodeOfOrigin harmonizedSystemCode measurement { weight { value unit } } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;
export const PRODUCT_VARIANTS_PAGE = 50;

// ---- Stock writes (package 2), verbatim from Appendix A ----

/** One change per call, resent byte for byte with the same key (4.2 Write). */
export const STOCK_APPLY_MUTATION = `#graphql
  mutation SyncPilotStockApply($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
    inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        id
        createdAt
        reason
        referenceDocumentUri
        changes(quantityNames: ["available"]) { name delta quantityAfterChange }
      }
      userErrors { code field message }
    }
  }
`;
/** At the mapped location only, no quantities; a new key per attempt (4.4 Seed). */
export const STOCK_ACTIVATE_MUTATION = `#graphql
  mutation SyncPilotStockActivate($inventoryItemId: ID!, $locationId: ID!, $idempotencyKey: String!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) @idempotent(key: $idempotencyKey) {
      inventoryLevel { id isActive updatedAt quantities(names: ["available"]) { name quantity } }
      userErrors { field message }
    }
  }
`;
/** The inventory history link a person checks an unresolved write against (4.3). */
export const STOCK_HISTORY_LINK_QUERY = `#graphql
  query SyncPilotStockHistoryLink($id: ID!) {
    inventoryItem(id: $id) { id sku tracked inventoryHistoryUrl duplicateSkuCount }
  }
`;
/** The stock changed sweep (4.6), and later the product changed sweep (5.6). */
export const CHANGED_PRODUCTS_QUERY = `#graphql
  query SyncPilotChangedProducts($after: String, $query: String!) {
    products(first: 100, after: $after, query: $query, sortKey: UPDATED_AT) {
      nodes { id handle status updatedAt }
      pageInfo { hasNextPage endCursor }
    }
  }
`;
