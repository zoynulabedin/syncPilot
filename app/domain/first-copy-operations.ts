/**
 * The first copy's and new products' operations (WPAS-v2 package 4), verbatim from the
 * brief's Appendix A, which validated them against Admin GraphQL 2026-10. Parsing only:
 * none has run on a store. Kept apart from sync-operations.ts and product-operations.ts
 * so packages built in parallel do not edit one list.
 */

// ---- switch-on ----

export const PREFLIGHT_QUERY = `#graphql
  query SyncPilotPreflight {
    shop {
      id
      myshopifyDomain
      currencyCode
      plan { partnerDevelopment shopifyPlus publicDisplayName }
      resourceLimits { locationLimit maxProductOptions maxProductVariants }
    }
    productVariantsCount(limit: null) { count precision }
    productsCount(limit: null) { count precision }
    currentAppInstallation { accessScopes { handle } }
  }
`;

/** Named apart from the import's LOCATIONS_QUERY (`SyncPilotLocations`), which stays as it is. */
export const SWITCH_ON_LOCATIONS_QUERY = `#graphql
  query SyncPilotSwitchOnLocations($after: String) {
    locations(first: 100, after: $after, includeInactive: true, includeLegacy: true) {
      nodes { id name isActive activatable deactivatable fulfillsOnlineOrders hasActiveInventory shipsInventory isFulfillmentService }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

/** Sales channels only: the catalogs resourcePublicationsV2 returns by default. */
export const PUBLICATIONS_QUERY = `#graphql
  query SyncPilotPublications($after: String) {
    publications(first: 50, after: $after, catalogType: APP) {
      nodes {
        id
        supportsFuturePublishing
        autoPublish
        catalog { id title ... on AppCatalog { apps(first: 1) { nodes { id title handle } } } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export const PAIR_ID_DEFINITION_QUERY = `#graphql
  query SyncPilotPairIdDefinition {
    metafieldDefinition(identifier: { ownerType: PRODUCT, namespace: "$app", key: "sync_id" }) {
      id
      namespace
      key
      type { name }
      capabilities { uniqueValues { enabled } }
    }
  }
`;

/** The preview's product figures that the import does not read (5.2 step 3). Page size 20 keeps the request under 1000 points; T15 confirms. */
export const PREVIEW_PRODUCTS_QUERY = `#graphql
  query SyncPilotPreviewProducts($after: String) {
    products(first: 20, after: $after, sortKey: ID) {
      nodes {
        id
        isGiftCard
        combinedListingRole
        hasVariantsThatRequiresComponents
        requiresSellingPlan
        variantsCount { count precision }
        options { linkedMetafield { namespace key } }
        otherMedia: media(first: 1, query: "media_type:VIDEO OR media_type:EXTERNAL_VIDEO OR media_type:MODEL_3D") { nodes { id mediaContentType } }
        resourcePublicationsV2(first: 10, onlyPublished: true) { nodes { publication { id } } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// ---- product reads ----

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

export const PRODUCT_BY_PAIR_ID_QUERY = `#graphql
  query SyncPilotProductByPairId($identifier: ProductIdentifierInput!) {
    productByIdentifier(identifier: $identifier) { id handle updatedAt }
  }
`;

export const NEW_PRODUCT_CLASSIFY_QUERY = `#graphql
  query SyncPilotNewProductClassify($id: ID!) {
    product(id: $id) {
      id
      createdAt
      updatedAt
      handle
      title
      status
      isGiftCard
      combinedListingRole
      hasVariantsThatRequiresComponents
      requiresSellingPlan
      variantsCount { count precision }
      marker: metafield(namespace: "$app", key: "sync_id") { value }
      variants(first: 50) { nodes { id sku selectedOptions { name value } } pageInfo { hasNextPage endCursor } }
    }
  }
`;

export const VARIANTS_BY_SKU_QUERY = `#graphql
  query SyncPilotVariantsBySku($query: String!, $after: String) {
    productVariants(first: 100, after: $after, query: $query) {
      nodes { id sku product { id handle } inventoryItem { id tracked } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export const PRODUCT_PUBLICATIONS_QUERY = `#graphql
  query SyncPilotProductPublications($id: ID!) {
    product(id: $id) {
      id
      status
      resourcePublicationsV2(first: 20, onlyPublished: true) {
        nodes { publication { id catalog { title } } isPublished publishDate }
      }
    }
  }
`;

export const PRODUCT_OPERATION_QUERY = `#graphql
  query SyncPilotProductOperation($id: ID!) {
    productOperation(id: $id) {
      __typename
      status
      product { id handle updatedAt descriptionHtml }
      ... on ProductSetOperation { id userErrors { code field message } }
      ... on ProductDeleteOperation { id deletedProductId userErrors { field message } }
    }
  }
`;

// ---- product writes: a response is the base only for the fields it selects ----

/** Page sizes in the response are variables set to the product's real counts (section 6). */
export const PRODUCT_SET_MUTATION = `#graphql
  mutation SyncPilotProductSet($input: ProductSetInput!, $identifier: ProductSetIdentifiers, $synchronous: Boolean!, $variantsFirst: Int!, $mediaFirst: Int!) {
    productSet(input: $input, identifier: $identifier, synchronous: $synchronous) {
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
        options { id name position optionValues { id name } }
        media(first: $mediaFirst, sortKey: POSITION) { nodes { id alt status mediaContentType } }
        variants(first: $variantsFirst) {
          nodes {
            id
            sku
            price
            compareAtPrice
            taxable
            inventoryPolicy
            position
            updatedAt
            selectedOptions { name value optionValue { id } }
            inventoryItem { id tracked requiresShipping measurement { weight { value unit } } }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
      productSetOperation { id status userErrors { code field message } }
      userErrors { code field message }
    }
  }
`;

export const PUBLISH_MUTATION = `#graphql
  mutation SyncPilotPublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      publishable { ... on Product { id status } }
      userErrors { field message }
    }
  }
`;

// ---- input shapes, validated as literals ----

/**
 * Shape of a create: pair id in the app-reserved namespace, no inventoryQuantities,
 * tracked explicit, filename token per image, the variant's file the same object as its
 * files entry, cost copied once. A literal is never sent, so it has no WRITE_GATES entry;
 * the create builder is tested against its shape.
 */
export const PRODUCT_SET_CREATE_LITERAL = `#graphql
  mutation LiteralProductSetCreate {
    productSet(
      synchronous: true
      identifier: { customId: { key: "sync_id", value: "9f6c1a0e-1111-4222-8333-444455556666" } }
      input: {
        title: "Winter hat"
        descriptionHtml: "<p>x</p>"
        vendor: "Acme"
        productType: "Hats"
        tags: ["a"]
        status: ACTIVE
        handle: "winter-hat"
        category: "gid://shopify/TaxonomyCategory/aa-1"
        seo: { title: "t", description: "d" }
        metafields: [{ namespace: "$app", key: "sync_id", type: "id", value: "9f6c1a0e-1111-4222-8333-444455556666" }]
        productOptions: [{ name: "Color", position: 1, values: [{ name: "Grey" }] }]
        files: [{ originalSource: "https://cdn.shopify.com/s/files/1/x.jpg", contentType: IMAGE, alt: "a", filename: "spm-9f6c1a0e-1.jpg", duplicateResolutionMode: APPEND_UUID }]
        variants: [
          {
            optionValues: [{ optionName: "Color", name: "Grey" }]
            position: 1
            sku: "SKU-1"
            barcodes: [{ value: "0123456789012", type: EAN }]
            price: "11.99"
            compareAtPrice: "20.00"
            taxable: true
            inventoryPolicy: DENY
            file: { originalSource: "https://cdn.shopify.com/s/files/1/x.jpg", contentType: IMAGE, alt: "a", filename: "spm-9f6c1a0e-1.jpg", duplicateResolutionMode: APPEND_UUID }
            inventoryItem: { tracked: true, requiresShipping: true, cost: "4.50", countryCodeOfOrigin: CA, harmonizedSystemCode: "650500", measurement: { weight: { unit: GRAMS, value: 10 } } }
          }
        ]
      }
    ) {
      product { id handle status updatedAt }
      productSetOperation { id status }
      userErrors { code field message }
    }
  }
`;
