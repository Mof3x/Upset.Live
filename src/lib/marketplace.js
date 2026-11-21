// The Marketplace (formerly the Shop): the public catalogue of things for sale.
// Old /shop addresses forward here (see LegacyShopRedirect in pages/VaultPages.jsx).
export const MARKETPLACE_PATH = "/marketplace";

// Vault categories that make up the Marketplace. Only open_public items that are not private are ever
// requested (see queries.js); the Marketplace lists the open items in these categories.
export const MARKETPLACE_CATEGORY_SLUGS = [
  "prints",
  "publications",
  "posters",
  "apparel",
  "music-digital-releases",
  "guest-works",
];

// Shops. Every product belongs to a shop: an artist's own shop, or the collective's house shop.
// A product with no shop set in Directus is a house product.
export const SHOPS_PATH = "/shops";
export const HOUSE_SHOP_SLUG = "upsetxociety";

// What the Marketplace (the general shop) lists: things listed for sale that are Artwork, from
// every shop. Merch only appears in its own shop (on the artist's page and the shop page). The Vault
// is separate: it shows what an editor marked "Show in Vault".
export function isMarketplaceItem(item) {
  return item.forSale && item.productType === "artwork";
}

// What a shop lists: everything it has for sale, artwork and merch. The house shop lists the
// house products (no shop set, or the house shop).
export function shopProducts(shop, items) {
  if (!shop) return [];
  const own = shop.isHouse ? items.filter((item) => item.fromHouse) : items.filter((item) => item.shop?.slug === shop.slug);
  return own.filter((item) => item.forSale);
}
