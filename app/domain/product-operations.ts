/**
 * The product passes' operations (WPAS-v2 package 3), verbatim from the brief's
 * Appendix A, which validated them against Admin GraphQL 2026-10. Parsing only: none
 * has run on a store. Kept apart from sync-operations.ts so packages built in parallel
 * do not edit one list.
 */

/** One product's fields, with the shop that answered, so a crossed token is caught. */
export const PRODUCT_CORE_QUERY = `#graphql
  query SyncPilotProductCore($id: ID!) {
    shop { myshopifyDomain }
    product(id: $id) {
      id
      title
      handle
      status
      descriptionHtml
      vendor
      productType
      tags
      templateSuffix
      createdAt
      updatedAt
      publishedAt
      isGiftCard
      combinedListingRole
      hasVariantsThatRequiresComponents
      requiresSellingPlan
      hasOnlyDefaultVariant
      variantsCount { count precision }
      mediaCount { count precision }
      seo { title description }
      category { id }
      options { id name position linkedMetafield { namespace key } optionValues { id name hasVariants } }
      marker: metafield(namespace: "$app", key: "sync_id") { value }
    }
  }
`;

/** One product's media in position order, a page at a time. */
export const PRODUCT_MEDIA_QUERY = `#graphql
  query SyncPilotProductMedia($id: ID!, $first: Int!, $after: String) {
    product(id: $id) {
      id
      media(first: $first, after: $after, sortKey: POSITION) {
        nodes {
          id
          alt
          mediaContentType
          status
          mediaErrors { code details message }
          ... on MediaImage {
            createdAt
            updatedAt
            fileStatus
            fileErrors { code details message }
            image { url width height altText }
            mimeType
            originalSource { fileSize }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;
export const PRODUCT_MEDIA_PAGE = 50;

/** The proof a product is gone: a null node, no errors, and the store's own domain. */
export const PRODUCT_EXISTS_QUERY = `#graphql
  query SyncPilotProductExists($ids: [ID!]!) {
    shop { myshopifyDomain }
    nodes(ids: $ids) {
      id
      ... on Product { title status updatedAt }
    }
  }
`;

/** Products changed since a time, newest last; one document shared with the stock changed sweep (4.6). */
export { CHANGED_PRODUCTS_QUERY } from "./sync-operations";

/** The whole store, 250 ids a call, with its exact product count for the wiped-store check. */
export const PRODUCT_SWEEP_PAGE_QUERY = `#graphql
  query SyncPilotProductSweepPage($after: String) {
    shop { myshopifyDomain }
    productsCount(limit: null) { count precision }
    products(first: 250, after: $after, sortKey: ID) {
      nodes { id updatedAt }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

/** Product fields. media(last: 5) finds a new image on a product that already has 50 or more. */
export const PRODUCT_FIELDS_MUTATION = `#graphql
  mutation SyncPilotProductFields($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
    productUpdate(product: $product, media: $media) {
      product {
        id
        title
        handle
        status
        descriptionHtml
        vendor
        productType
        tags
        updatedAt
        seo { title description }
        category { id }
        media(last: 5, sortKey: POSITION) { nodes { id alt status mediaContentType } }
      }
      userErrors { field message }
    }
  }
`;

export const TAGS_ADD_MUTATION = `#graphql
  mutation SyncPilotTagsAdd($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) {
      node { id ... on Product { tags updatedAt } }
      userErrors { field message }
    }
  }
`;

export const TAGS_REMOVE_MUTATION = `#graphql
  mutation SyncPilotTagsRemove($id: ID!, $tags: [String!]!) {
    tagsRemove(id: $id, tags: $tags) {
      node { id ... on Product { tags updatedAt } }
      userErrors { field message }
    }
  }
`;

// ---- Deletes (package 7), verbatim from Appendix A ----

/** The twin's stock at every location, for the last copy (5.5 stage 3), a page at a time. */
export const ITEM_LEVELS_QUERY = `#graphql
  query SyncPilotItemLevels($id: ID!, $after: String) {
    inventoryItem(id: $id) {
      id
      sku
      tracked
      trackedEditable { locked reason }
      inventoryLevels(first: 50, after: $after, includeInactive: true) {
        nodes {
          id
          isActive
          updatedAt
          location { id isActive }
          quantities(names: ["available", "on_hand", "committed"]) { name quantity updatedAt }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

/** The delete (5.5 stage 5). WRITE_GATES gives it SYNC and the delete switch. */
export const PRODUCT_DELETE_MUTATION = `#graphql
  mutation SyncPilotProductDelete($input: ProductDeleteInput!, $synchronous: Boolean) {
    productDelete(input: $input, synchronous: $synchronous) {
      deletedProductId
      productDeleteOperation { id status deletedProductId userErrors { field message } }
      userErrors { field message }
    }
  }
`;

// ---- Variants (package 5), verbatim from Appendix A ----

/** Changed variant fields only, all or nothing; sku, tracked, requiresShipping and weight through inventoryItem. */
export const VARIANTS_UPDATE_MUTATION = `#graphql
  mutation SyncPilotVariantsUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: false) {
      product { id updatedAt }
      productVariants {
        id
        sku
        price
        compareAtPrice
        taxable
        inventoryPolicy
        updatedAt
        barcodes(first: 5) { nodes { value type } }
        selectedOptions { name value optionValue { id } }
        inventoryItem { id tracked requiresShipping measurement { weight { value unit } } }
      }
      userErrors { code field message }
    }
  }
`;

/** A variant a person added in the other store: option values by name, tracked explicit, no quantities. */
export const VARIANTS_CREATE_MUTATION = `#graphql
  mutation SyncPilotVariantsCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
    productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
      product { id updatedAt }
      productVariants {
        id
        sku
        price
        compareAtPrice
        taxable
        inventoryPolicy
        updatedAt
        barcodes(first: 5) { nodes { value type } }
        selectedOptions { name value optionValue { id } }
        inventoryItem { id tracked requiresShipping measurement { weight { value unit } } }
      }
      userErrors { code field message }
    }
  }
`;

/** A variant removal, under the guard, the delete switch and the direction's approval. */
export const VARIANTS_DELETE_MUTATION = `#graphql
  mutation SyncPilotVariantsDelete($productId: ID!, $variantsIds: [ID!]!) {
    productVariantsBulkDelete(productId: $productId, variantsIds: $variantsIds) {
      product { id updatedAt }
      userErrors { code field message }
    }
  }
`;

/**
 * "Use store A's" or "Use store B's" only (5.4 Structure). Its own name, so WRITE_GATES
 * gives it the delete gate: the list removes any variant it omits.
 */
export const STRUCTURE_REWRITE_MUTATION = `#graphql
  mutation SyncPilotStructureRewrite($input: ProductSetInput!, $identifier: ProductSetIdentifiers!, $synchronous: Boolean!, $variantsFirst: Int!) {
    productSet(input: $input, identifier: $identifier, synchronous: $synchronous) {
      product {
        id
        updatedAt
        options { id name position optionValues { id name hasVariants } }
        variants(first: $variantsFirst) {
          nodes { id sku position updatedAt selectedOptions { name value optionValue { id } } inventoryItem { id tracked } }
          pageInfo { hasNextPage endCursor }
        }
      }
      productSetOperation { id status userErrors { code field message } }
      userErrors { code field message }
    }
  }
`;

// ---- Images (package 6), verbatim from Appendix A ----

/**
 * Images by id: status, errors, stamp and URL. Package 4 lists it too, for MEDIA_FOLLOWUP
 * after a copy; one constant serves both.
 */
export const MEDIA_STATUS_QUERY = `#graphql
  query SyncPilotMediaStatus($ids: [ID!]!) {
    nodes(ids: $ids) {
      id
      ... on MediaImage {
        alt
        status
        fileStatus
        mediaErrors { code details message }
        fileErrors { code details message }
        image { url width height }
        originalSource { fileSize }
      }
    }
  }
`;

/** productReorderMedia returns only a job; a pass skips the media order compare on that side until done. */
export const JOB_STATUS_QUERY = `#graphql
  query SyncPilotJobStatus($id: ID!) {
    job(id: $id) { id done }
  }
`;

/** Alt text, removal from a product (referencesToRemove) and a replaced file (originalSource). */
export const FILE_REFERENCES_MUTATION = `#graphql
  mutation SyncPilotFileReferences($files: [FileUpdateInput!]!) {
    fileUpdate(files: $files) {
      files { id fileStatus alt }
      userErrors { code field message }
    }
  }
`;

/** Only for a FAILED image the app added (INVALID_FAILED_MEDIA_STATE, 5.4). */
export const FILE_DELETE_MUTATION = `#graphql
  mutation SyncPilotFileDelete($fileIds: [ID!]!) {
    fileDelete(fileIds: $fileIds) {
      deletedFileIds
      userErrors { code field message }
    }
  }
`;

export const REORDER_MEDIA_MUTATION = `#graphql
  mutation SyncPilotReorderMedia($id: ID!, $moves: [MoveInput!]!) {
    productReorderMedia(id: $id, moves: $moves) {
      job { id done }
      mediaUserErrors { code field message }
    }
  }
`;

export const VARIANT_MEDIA_ATTACH_MUTATION = `#graphql
  mutation SyncPilotVariantMediaAttach($productId: ID!, $variantMedia: [ProductVariantAppendMediaInput!]!) {
    productVariantAppendMedia(productId: $productId, variantMedia: $variantMedia) {
      productVariants { id }
      userErrors { code field message }
    }
  }
`;

export const VARIANT_MEDIA_DETACH_MUTATION = `#graphql
  mutation SyncPilotVariantMediaDetach($productId: ID!, $variantMedia: [ProductVariantDetachMediaInput!]!) {
    productVariantDetachMedia(productId: $productId, variantMedia: $variantMedia) {
      productVariants { id }
      userErrors { code field message }
    }
  }
`;

/** The fallback on IMAGE_DOWNLOAD_FAILURE: bytes fetched from Shopify's CDN, uploaded here. */
export const STAGED_UPLOAD_MUTATION = `#graphql
  mutation SyncPilotStagedUpload($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }
`;
