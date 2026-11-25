import { useEffect, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import VaultItemCard from "../components/cards/VaultItemCard";
import ShopCard from "../components/cards/ShopCard";
import AddToBasket from "../components/basket/AddToBasket";
import EnquiryForm from "../components/forms/EnquiryForm";
import CardGrid from "../components/layout/CardGrid";
import { DetailHeader, PageIntro } from "../components/layout/PageIntro";
import PageState from "../components/layout/PageState";
import RelatedRail from "../components/rails/RelatedRail";
import CategoryNav from "../components/ui/CategoryNav";
import ContentState from "../components/ui/ContentState";
import MediaFrame from "../components/ui/MediaFrame";
import Prose from "../components/ui/Prose";
import {
  getOpenShopByArtistSlug,
  getOpenShopBySlug,
  getOpenShops,
  getOpenVaultItemBySlug,
  getOpenVaultItems,
  getVaultCategories,
} from "../lib/queries";
import { normalizeShop, normalizeVaultItem } from "../lib/normalise";
import { gateStatus, usePageTitle } from "../lib/resourceState";
import useDirectusResource from "../lib/useDirectusResource";
import "./CorePages.css";
import { useBasket } from "../lib/basket";
import { checkoutEnabled, clearPendingCheckout, markPaid } from "../lib/checkout";
import { contactEmail } from "../lib/forms";
import { recordPath } from "../lib/paths";
import {
  isMarketplaceItem,
  MARKETPLACE_CATEGORY_SLUGS,
  MARKETPLACE_PATH,
  SHOPS_PATH,
  shopProducts,
} from "../lib/marketplace";


const identity = (record) => record;

// The name shown for a product's shop. Products without a shop are the collective's.
const HOUSE_SHOP_NAME = "UpsetXociety";
const shopNameOf = (item) => item.shop?.name || HOUSE_SHOP_NAME;

function nameFromSlug(slug) {
  const text = slug.replace(/-/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// The short availability line on an item page. `canBuy` is true when the item
// is buyable AND checkout is switched on (VITE_CHECKOUT_ENDPOINT is set).
function availabilityLabel(item, canBuy) {
  if (item.soldOut) return "Sold out";
  if (canBuy) return "Available";
  if (item.status === "available") return "Open for enquiries";
  if (item.status === "archived") return "Archived";
  return "";
}

// The sentence above the enquiry form, matched to whether the item can be bought.
function enquiryIntro(item, canBuy) {
  if (item.soldOut) {
    return "This has sold out. Ask us about future editions, or whether one may come back. We reply personally.";
  }
  if (canBuy) return "Want to know more before you buy? Ask about provenance, sizing or shipping. We reply personally.";
  return "Tell us what you would like to know about this edition: provenance, availability or shipping. We reply personally.";
}

function ItemGrid({ items, basePath }) {
  if (!items.length) return <ContentState status="empty" />;
  return (
    <CardGrid min="220px">
      {items.map((item) => (
        <VaultItemCard key={item.slug} {...item} basePath={basePath} />
      ))}
    </CardGrid>
  );
}

export function VaultPage() {
  usePageTitle("Vault");
  const [activeCategory, setActiveCategory] = useState("All");
  const items = useDirectusResource(getOpenVaultItems, [], normalizeVaultItem);
  const gate = gateStatus(items);

  if (gate !== "success") return <PageState status={gate} />;

  // The Vault lists the open products whose Type is Vault item.
  const vaultItems = items.data.filter((item) => item.showInVault);
  const categories = ["All", ...new Set(vaultItems.map((item) => item.category).filter(Boolean))];
  const visible =
    activeCategory === "All" ? vaultItems : vaultItems.filter((item) => item.category === activeCategory);

  return (
    <main className="core-page page-content">
      <PageIntro
        eyebrow="Archive / Vault"
        title="Vault"
        description="A slower room for original works, limited editions and archive objects."
      />
      <CategoryNav
        label="Filter the Vault by category"
        categories={categories}
        activeCategory={activeCategory}
        onChange={setActiveCategory}
      />
      <ItemGrid items={visible} basePath="/vault" />
    </main>
  );
}

function MarketplaceListing({ categorySlug }) {
  const navigate = useNavigate();
  const [activeShop, setActiveShop] = useState("All");
  const items = useDirectusResource(getOpenVaultItems, [], normalizeVaultItem);
  const { data: categories } = useDirectusResource(getVaultCategories, [], identity);
  const marketCategories = categories.filter((category) => MARKETPLACE_CATEGORY_SLUGS.includes(category.slug));
  const active =
    marketCategories.find((category) => category.slug === categorySlug) ||
    (categorySlug ? { slug: categorySlug, name: nameFromSlug(categorySlug) } : null);
  usePageTitle(active ? `${active.name} · Marketplace` : "Marketplace");

  const gate = gateStatus(items);
  if (gate !== "success") return <PageState status={gate} />;

  const marketItems = items.data.filter(isMarketplaceItem);
  const inCategory = active ? marketItems.filter((item) => item.categorySlug === active.slug) : marketItems;
  const visible = activeShop === "All" ? inCategory : inCategory.filter((item) => shopNameOf(item) === activeShop);
  // The shop filter appears once products come from more than one shop.
  const shopNames = [...new Set(marketItems.map(shopNameOf))].sort((a, b) => a.localeCompare(b));
  const labels = ["All", ...new Set([...marketCategories.map((category) => category.name), ...(active ? [active.name] : [])])];

  return (
    <main className="core-page page-content">
      <PageIntro
        eyebrow={active ? "Marketplace" : "Editions"}
        title={active ? active.name : "Marketplace"}
        description="Prints, publications, posters, apparel and releases from the haus. Each edition opens with its story first."
      />
      <CategoryNav
        label="Marketplace categories"
        categories={labels}
        activeCategory={active ? active.name : "All"}
        onChange={(label) => {
          const target = marketCategories.find((category) => category.name === label);
          navigate(target ? recordPath(MARKETPLACE_PATH, target.slug) : MARKETPLACE_PATH);
        }}
      />
      {shopNames.length > 1 && (
        <CategoryNav
          title="Shop"
          label="Filter the Marketplace by shop"
          categories={["All", ...shopNames]}
          activeCategory={activeShop}
          onChange={setActiveShop}
        />
      )}
      <ItemGrid items={visible} basePath={MARKETPLACE_PATH} />
      <p className="core-notice">
        <Link to={SHOPS_PATH}>See every shop →</Link>
      </p>
    </main>
  );
}

export function MarketplacePage() {
  return <MarketplaceListing />;
}

function VaultObject({ slug, basePath, sectionLabel }) {
  const itemResource = useDirectusResource(
    ({ signal }) => getOpenVaultItemBySlug(slug, { signal }),
    null,
    normalizeVaultItem,
    slug
  );
  const item = itemResource.data;
  usePageTitle(item?.title || sectionLabel);

  const gate = gateStatus(itemResource);
  if (gate !== "success") return <PageState status={gate} />;

  if (!item) {
    return <PageState status="notFound" actionTo={basePath} actionLabel={`Return to ${sectionLabel}`} />;
  }

  const [lead, ...rest] = item.gallery;
  // Show the Buy button only when the item can be sold (price + stock, see
  // normalizeVaultItem) and the checkout Worker is configured.
  const canBuy = item.buyable && checkoutEnabled;
  const availability = availabilityLabel(item, canBuy);
  // When buying isn't possible, the price (if any) goes in the header line instead.
  const headerPrice = !canBuy && !item.soldOut ? item.priceLabel : "";
  // An artist's shop that isn't connected to Stripe yet: its products are enquiry-only.
  const awaitingPayments = !item.payable && item.status === "available" && item.price !== null && item.inventory > 0;

  return (
    <main className="core-detail page-content">
      <DetailHeader eyebrow={sectionLabel} title={item.title} items={[item.category, item.edition, headerPrice]} />

      <section className="core-detail__grid">
        {lead ? (
          <MediaFrame ratio="4 / 5">
            <img src={lead.url} alt={lead.alt} />
          </MediaFrame>
        ) : (
          <div />
        )}

        <div className="core-detail__body">
          {item.shop && (
            <p className="core-detail__credits">
              From <Link to={recordPath(SHOPS_PATH, item.shop.slug)}>{item.shop.name}</Link>
            </p>
          )}
          {item.work && (
            <p className="core-detail__credits">
              The work: <Link to={recordPath("/works", item.work.slug)}>{item.work.title || "see the work"}</Link>
            </p>
          )}
          {item.artists.length > 0 && (
            <ul className="core-detail__credits" aria-label="Artists">
              {item.artists.map((artist) => (
                <li key={artist.slug}>
                  {artist.role ? `${artist.role}: ` : "By "}
                  <Link to={recordPath("/artists", artist.slug)}>{artist.name}</Link>
                </li>
              ))}
            </ul>
          )}
          <Prose className="core-detail__body" paragraphs={item.description} />
          {availability && <p className="core-notice">{availability}</p>}
          {awaitingPayments && checkoutEnabled && (
            <p className="core-notice">Online payment for {item.shop.name} isn't switched on yet. Ask about buying it below.</p>
          )}
          {/* The story comes first; the basket control sits under it. `section`
              is where the basket's link back to this item points. */}
          {canBuy && <AddToBasket item={item} section={basePath === "/vault" ? "vault" : "marketplace"} />}
        </div>
      </section>

      {rest.length > 0 && (
        <section className="core-section" aria-label="More images">
          <ul className="core-gallery">
            {rest.map((image, index) => (
              <li key={`${image.url}-${index}`}>
                <figure>
                  <MediaFrame ratio="4 / 5">
                    <img src={image.url} alt={image.alt} loading="lazy" />
                  </MediaFrame>
                  {image.caption && <figcaption>{image.caption}</figcaption>}
                </figure>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* The enquiry form stays on every open item, including buyable and sold-out ones. */}
      {item.status !== "archived" && (
        <section className="core-section" aria-labelledby="request-info">
          <h2 id="request-info">{canBuy ? "Questions" : "Request information"}</h2>
          <p className="core-notice">{enquiryIntro(item, canBuy)}</p>
          <EnquiryForm
            kind="vault-request"
            subject={`Vault enquiry: ${item.title}`}
            submitLabel={canBuy ? "Send question" : "Request information"}
            initialValues={{ message: `I would like to know more about "${item.title}".` }}
            fields={[
              { name: "name", label: "Name", required: true, autoComplete: "name" },
              { name: "email", label: "Email", type: "email", required: true, autoComplete: "email" },
              { name: "message", label: "Message", type: "textarea", required: true, rows: 5 },
            ]}
          />
        </section>
      )}

      <RelatedRail
        groups={[
          {
            label: "Artists",
            items: item.artists.map((artist) => ({ to: recordPath("/artists", artist.slug), label: `Meet ${artist.name}` })),
          },
          {
            label: "Shop",
            items: item.shop ? [{ to: recordPath(SHOPS_PATH, item.shop.slug), label: `More from ${item.shop.name}` }] : [],
          },
          { label: sectionLabel, items: [{ to: basePath, label: `Back to the ${sectionLabel.toLowerCase()}` }] },
        ]}
      />
    </main>
  );
}

export function VaultItemPage() {
  const { slug } = useParams();
  return <VaultObject slug={slug} basePath="/vault" sectionLabel="Vault" />;
}

// /order/next and /order/complete: where Stripe sends a buyer after paying a page
// (the success_url set by the checkout Worker, with ?session_id=...). A basket from
// several shops is paid on one Stripe page per shop: this page marks the page paid,
// takes those items out of the basket and opens the next page by itself. After the
// last one it says thank you and lists what was bought, by shop. Each shop's Stripe
// account emails its own receipt.
// It lives under /order/ because /marketplace/:slug would read "complete" as an item.
export function OrderCompletePage() {
  const { search } = useLocation();
  const { remove, clear } = useBasket();
  // Marks the paid page once, when the page opens (see markPaid in lib/checkout.js;
  // safe to repeat). null = a checkout this browser doesn't know.
  const [result] = useState(() => markPaid(new URLSearchParams(search).get("session_id") || ""));
  usePageTitle(result?.next ? "Next payment" : "Thank you");

  useEffect(() => {
    if (!result) {
      // An older checkout: it was paid, so empty the basket.
      clear();
      clearPendingCheckout();
      return undefined;
    }
    result.payment.lines.forEach((line) => remove(line.slug));
    if (!result.next) {
      clearPendingCheckout();
      // A single-page checkout from before shops: everything in it was paid.
      if (!result.payment.lines.length) clear();
      return undefined;
    }
    // Opens the next payment page by itself after a moment (the button does the same).
    const timer = setTimeout(() => window.location.assign(result.next.url), 2500);
    return () => clearTimeout(timer);
  }, [result, remove, clear]);

  if (result?.next) {
    return (
      <main className="core-page page-content">
        <PageIntro
          eyebrow={`Payment ${result.number - 1} of ${result.total} done`}
          title={`Next: ${result.next.name || "your next payment"}`}
          description={`Payment ${result.number} of ${result.total}. Taking you to its Stripe page…`}
        />
        <p className="core-notice">
          <a className="basket-button" href={result.next.url}>
            Continue to payment {result.number} of {result.total}
          </a>
        </p>
        <p className="core-notice">
          Everything else in your basket is still held for you. You can also finish later from your <Link to="/basket">basket</Link>.
        </p>
      </main>
    );
  }

  const paid = result ? result.plan.payments.filter((payment) => payment.paid) : [];
  return (
    <main className="core-page page-content">
      <PageIntro
        eyebrow="Order received"
        title="Thank you"
        description={
          paid.length > 1
            ? "Your payments went through. Each shop's receipt comes by email from Stripe."
            : "Your payment went through. Stripe is emailing your receipt, and we will be in touch about delivery."
        }
      />
      {result?.expired && (
        <p className="core-notice">
          The time to pay the other shops ran out, so those items are back in your <Link to="/basket">basket</Link> and on sale again.
        </p>
      )}
      {paid.some((payment) => payment.lines.length) && (
        <ul className="core-detail__credits" aria-label="What you bought">
          {paid.map((payment) => (
            <li key={payment.session}>
              {payment.name ? `${payment.name}: ` : ""}
              {payment.lines.map((line) => (line.quantity > 1 ? `${line.title} × ${line.quantity}` : line.title)).join(", ")}
            </li>
          ))}
        </ul>
      )}
      <p className="core-notice">
        Questions about your order? Write to {contactEmail} and include the name on your receipt.
      </p>
      <RelatedRail
        title="Keep exploring"
        groups={[
          {
            label: "Collections",
            items: [
              { to: MARKETPLACE_PATH, label: "Back to the Marketplace" },
              { to: "/vault", label: "Back to the Vault" },
            ],
          },
        ]}
      />
    </main>
  );
}

// /marketplace/:slug is either a category (e.g. /marketplace/prints) or an item.
export function MarketplaceSlugPage() {
  const { slug } = useParams();

  if (MARKETPLACE_CATEGORY_SLUGS.includes(slug)) return <MarketplaceListing key={slug} categorySlug={slug} />;
  return <VaultObject key={slug} slug={slug} basePath={MARKETPLACE_PATH} sectionLabel="Marketplace" />;
}

// The Shop was renamed the Marketplace. Old addresses (shared links, bookmarks, search results)
// forward to the same page under /marketplace, keeping any ?query and #anchor.
export function LegacyShopRedirect() {
  const { slug } = useParams();
  const { search, hash } = useLocation();
  const to = slug ? recordPath(MARKETPLACE_PATH, slug) : MARKETPLACE_PATH;
  return <Navigate to={`${to}${search}${hash}`} replace />;
}

// ------------------------------------------------------------------ shops

// /shops: every open shop.
export function ShopsPage() {
  usePageTitle("Shops");
  const shops = useDirectusResource(getOpenShops, [], normalizeShop);
  const gate = gateStatus(shops);
  if (gate !== "success") return <PageState status={gate} />;

  // The house shop first, then the artists' shops by name (the query sorts by name).
  const list = shops.data.filter(Boolean);
  const ordered = [...list.filter((shop) => shop.isHouse), ...list.filter((shop) => !shop.isHouse)];

  return (
    <main className="core-page page-content">
      <PageIntro
        eyebrow="Marketplace"
        title="Shops"
        description="Artists in the haus run their own shops. Each sale goes to the shop that made it."
      />
      {ordered.length ? (
        <CardGrid min="240px">
          {ordered.map((shop) => (
            <ShopCard key={shop.slug} {...shop} to={recordPath(SHOPS_PATH, shop.slug)} />
          ))}
        </CardGrid>
      ) : (
        <ContentState status="empty" />
      )}
      <RelatedRail groups={[{ label: "Marketplace", items: [{ to: MARKETPLACE_PATH, label: "Everything in the Marketplace" }] }]} />
    </main>
  );
}

// One shop's page: banner, name, intro and its products. The same page is at /shops/<shop>
// and /artists/<artist>/shop.
function ShopView({ shopResource, notFoundTo, notFoundLabel }) {
  const shop = shopResource.data;
  const items = useDirectusResource(getOpenVaultItems, [], normalizeVaultItem, "shop-items");
  usePageTitle(shop?.name || "Shop");

  const gate = gateStatus(shopResource);
  if (gate !== "success") return <PageState status={gate} />;
  if (!shop) return <PageState status="notFound" actionTo={notFoundTo} actionLabel={notFoundLabel} />;

  const products = items.status === "success" ? shopProducts(shop, items.data) : [];

  return (
    <main className="core-page page-content shop-page">
      {shop.banner && (
        <MediaFrame ratio="3 / 1">
          <img src={shop.banner} alt={shop.bannerAlt} />
        </MediaFrame>
      )}
      <PageIntro eyebrow="Shop" title={shop.name} description={shop.intro[0] || ""} />
      {shop.intro.length > 1 && <Prose className="core-detail__body" paragraphs={shop.intro.slice(1)} />}
      {shop.artist && (
        <p className="core-notice">
          Run by <Link to={recordPath("/artists", shop.artist.slug)}>{shop.artist.name}</Link>
        </p>
      )}
      {items.status === "loading" ? <ContentState status="loading" /> : <ItemGrid items={products} basePath={MARKETPLACE_PATH} />}
      <RelatedRail
        groups={[
          {
            label: "Marketplace",
            items: [
              { to: SHOPS_PATH, label: "All shops" },
              { to: MARKETPLACE_PATH, label: "Everything in the Marketplace" },
            ],
          },
        ]}
      />
    </main>
  );
}

// /shops/:slug
export function ShopPage() {
  const { slug } = useParams();
  const shop = useDirectusResource(({ signal }) => getOpenShopBySlug(slug, { signal }), null, normalizeShop, slug);
  return <ShopView key={slug} shopResource={shop} notFoundTo={SHOPS_PATH} notFoundLabel="See all shops" />;
}

// /artists/:slug/shop: the shop run by that artist.
export function ArtistShopPage() {
  const { slug } = useParams();
  const shop = useDirectusResource(
    ({ signal }) => getOpenShopByArtistSlug(slug, { signal }),
    null,
    normalizeShop,
    `artist-shop:${slug}`
  );
  return <ShopView key={slug} shopResource={shop} notFoundTo={recordPath("/artists", slug)} notFoundLabel="Back to the artist" />;
}
