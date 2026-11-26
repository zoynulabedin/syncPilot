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
