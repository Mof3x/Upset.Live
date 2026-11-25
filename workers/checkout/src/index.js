// Checkout Worker for upset.live
// ==============================
//
// A small server (a Cloudflare Worker) that sits between the website, Stripe
// and Directus. The website itself is static (GitHub Pages), so it cannot keep
// a Stripe secret key; this Worker keeps it instead.
//
// The Marketplace is a shop of shops. Each product belongs to the collective's
// house shop (paid into the collective's Stripe account) or to an artist's shop
// (paid into the artist's OWN Stripe account, a "connected account" made through
// Stripe Connect). The collective takes PLATFORM_FEE_PERCENT (6%) of artist
// sales as a Stripe "application fee"; house sales have no fee.
//
// It answers these addresses:
//
//   POST /checkout        The basket page calls this with
//                         { items: [{ slug, quantity }, ...] }.
//                         Holds the stock of every line, then opens one Stripe
//                         checkout page PER SHOP. Answers
//                         { payments: [{ shop, name, account, url, session,
//                         expires_at, slugs }], url, session, expires_at }:
//                         the site sends the buyer through the pages in order.
//                         `url`/`session`/`expires_at` repeat the first page.
//                         Or { error, ... } with a 4xx/5xx.
//
//   POST /release         The basket page calls this with { session, account? }
//                         to cancel a checkout page the buyer left unpaid. We ask
//                         Stripe to expire it; Stripe then sends the "expired"
//                         webhook, which puts the stock back. Answers
//                         { released: true | false }.
//
//   POST /stripe-webhook  Stripe tells us about the COLLECTIVE's own checkouts.
//                         We act on "checkout.session.expired" (never paid):
//                         the held stock goes back.
//
//   POST /stripe-connect-webhook
//                         Stripe tells us about ARTISTS' accounts:
//                         - checkout.session.expired: stock goes back, as above;
//                         - account.updated: ticks or unticks the shop's
//                           "Ready to sell" in Directus;
//                         - charge.refunded: only when REFUND_PLATFORM_FEE is
//                           "true", gives back the matching part of the 6% fee.
//                           It is "false": the collective keeps its 6% on refunds.
//
//   GET  /connect?shop=<id>&token=<token>
//                         The "Connect Stripe" link on a shop in Directus. Starts
//                         (or continues) the artist's Stripe sign-up. A shop
//                         keeps the first Stripe account it gets: the link can
//                         never swap in another one, and once the account can
//                         take payments the link stops working altogether.
//   GET  /connect/done    Where Stripe sends the artist back after sign-up.
//
// How stock works (vault_items.inventory in Directus is the stock count):
//
//   1. Checkout is pressed -> for every line in the basket we take its quantity
//                             off the stock straight away (a "hold") and open
//                             the Stripe pages, which last about 30 minutes.
//   2. Buyer pays a page   -> nothing else to do: the units are already gone.
//   3. Buyer gives up      -> after ~30 minutes Stripe tells us each unpaid page
//                             expired, and we add that page's units back.
//
// Safety rules this file follows:
//
//   - The browser only sends slugs and quantities. Titles, prices, stock and
//     which shop gets paid are read from Directus here.
//   - The Directus token used here can read open vault items and shops, change
//     `inventory`, and set a shop's Stripe account id (only while it is empty)
//     and "Ready to sell" (the "Checkout Worker" policy). Nothing else.
//   - A basket is all or nothing: if one line can't be held, the lines already
//     held are given back and the buyer is told which item ran out.
//   - An artist's product is only sold when their shop is Open, Ready to sell
//     and has a Stripe account; otherwise it is "not available".
//   - If something breaks halfway, stock ends up too LOW, never too high. The
//     site might wrongly say "Sold out", but it can never sell something twice.

// How long a checkout (and its hold) lasts. Stripe's minimum is 30 minutes;
// the extra minute stops Stripe rejecting it if the clocks differ slightly.
const HOLD_SECONDS = 31 * 60;

// Basket limits. The site uses the same numbers (src/lib/basket.js and
// src/lib/checkout.js). They keep one visitor from holding a large share of the
// stock, keep the list of holds short enough to store on a Stripe checkout (500
// characters), and keep the number of payment pages reasonable.
const MAX_LINES = 10;
const MAX_QUANTITY = 10;
const MAX_SHOPS = 5;

// How many times we retry a stock change when someone else changed the same
// item at the same moment (see adjustInventory).
const CAS_ATTEMPTS = 3;

// How long we remember a Stripe event (and each line of it) we've already
// handled. Stripe can send the same event more than once, for up to 3 days.
const EVENT_TTL_SECONDS = 7 * 24 * 60 * 60;

// A Stripe webhook older than this (in seconds) is refused, so an old captured
// request can't be replayed later.
const SIGNATURE_TOLERANCE_SECONDS = 300;

// Slugs longer than this are refused before we ask Directus anything.
const SLUG_MAX_LENGTH = 200;

// "Connect Stripe" pages one visitor (IP address) may open per hour.
const MAX_CONNECTS_PER_IP_HOUR = 20;

const STRIPE_API = "https://api.stripe.com";
// Artists' accounts use Stripe's Accounts v2 API (new Connect platforms must). It needs a pinned
// version; STRIPE_V2_VERSION in wrangler.toml overrides this default.
const STRIPE_V2_VERSION = "2026-11-18.endive";
const ACCOUNT_ID = /^acct_[A-Za-z0-9]{1,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const encoder = new TextEncoder();

// Entry point: Cloudflare calls this for every request to the Worker.
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/checkout") return await handleCheckout(request, env);
      if (pathname === "/release") return await handleRelease(request, env);
      if (pathname === "/stripe-webhook") return await handleWebhook(request, env, { connect: false });
      if (pathname === "/stripe-connect-webhook") return await handleWebhook(request, env, { connect: true });
      if (pathname === "/connect") return await handleConnect(request, env);
      if (pathname === "/connect/done") return await handleConnectDone(request, env);
      return json({ error: "not_found" }, 404);
    } catch (error) {
      // Anything unexpected (Directus down, a missing secret...) ends here.
      // The details go to the Worker log, never to the visitor.
      console.error(error);
      if (pathname.startsWith("/connect")) {
        return page(500, "Something went wrong", "Stripe or the CMS didn't answer. Please try the link again in a few minutes.");
      }
      return json({ error: "server_error" }, 500, corsHeaders(request, env));
    }
  },
};

// ---------------------------------------------------------------------------
// POST /checkout — hold a whole basket, then one Stripe page per shop
// ---------------------------------------------------------------------------

async function handleCheckout(request, env) {
  // Only our own site (and local development) may start a checkout.
  // `origin` is that site's address, e.g. "https://upset.live", or null.
  const origin = allowedOrigin(request, env);
  const cors = corsHeaders(request, env);

  if (request.method === "OPTIONS") return preflight(origin, cors);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, cors);
  if (!origin) return json({ error: "origin_not_allowed" }, 403, cors);

  // Read and check the basket: [{ slug, quantity }, ...].
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request" }, 400, cors);
  }
  const lines = basketFrom(body);
  if (!lines) return json({ error: "bad_request" }, 400, cors);

  // Stop one visitor from holding lots of stock at once (see underHoldLimit).
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await underHoldLimit(env, ip))) return json({ error: "too_many_holds" }, 429, cors);

  // Look every item up. Each must be open to the public, marked "available",
  // have a title and a price above zero, and belong to a shop that can be paid.
  const items = await Promise.all(lines.map((line) => readItem(env, line.slug)));
  const payees = items.map((entry) => (entry ? payeeOf(entry, env) : null));
  const unavailable = lines
    .filter((line, index) => !items[index] || !(Number(items[index].price) > 0) || !items[index].title || !payees[index])
    .map((line) => line.slug);
  if (unavailable.length) return json({ error: "not_available", unavailable }, 404, cors);

  // One payment page per shop, in the order the shops first appear in the basket.
  const groups = new Map();
  lines.forEach((line, index) => {
    const payee = payees[index];
    if (!groups.has(payee.key)) groups.set(payee.key, { payee, entries: [] });
    groups.get(payee.key).entries.push({ line, item: items[index], index });
  });
  if (groups.size > MAX_SHOPS) return json({ error: "too_many_shops", max: MAX_SHOPS }, 400, cors);

  // Each line needs enough stock. `available` tells the basket page how many
  // are left of every line that is short, so it can offer the rest.
  const short = {};
  lines.forEach((line, index) => {
    const stock = Math.max(0, Math.floor(Number(items[index].inventory) || 0));
    if (stock < line.quantity) short[line.slug] = stock;
  });
  if (Object.keys(short).length) return json({ error: "sold_out", available: short }, 409, cors);

  // Hold every line. If one fails (someone bought the last ones a moment ago),
  // give back the lines already held, so the basket is all or nothing.
  const held = [];
  try {
    for (const [index, line] of lines.entries()) {
      const hold = await adjustInventory(env, items[index].id, -line.quantity);
      if (!hold.ok) {
        await releaseAll(env, held);
        return json({ error: "sold_out", available: { [line.slug]: hold.inventory ?? 0 } }, 409, cors);
      }
      held.push({ id: items[index].id, quantity: line.quantity });
    }
  } catch (error) {
    // Directus failed halfway: give back what was held, then report the error.
    await releaseAll(env, held);
    throw error;
  }

  // One Stripe page per shop. If one can't be created, cancel the pages already
  // made (their "expired" webhook gives their stock back) and give back the
  // stock of the shops that got no page.
  const groupList = [...groups.values()];
  const basketId = crypto.randomUUID();
  const created = [];
  try {
    for (const [number, group] of groupList.entries()) {
      const session = await createStripeSession(env, group, origin, { basketId, number: number + 1, total: groupList.length });
      created.push({ group, session });
    }
  } catch (error) {
    console.error(error);
    for (const { group, session } of created) {
      try {
        await expireStripeSession(env, session.id, group.payee.account);
      } catch (expireError) {
        // It expires by itself after 31 minutes, and the webhook then gives the stock back.
        console.error("Cancelling a checkout page failed", session.id, expireError);
      }
    }
    const withoutPage = groupList.slice(created.length).flatMap((group) => group.entries.map((entry) => held[entry.index]));
    await releaseAll(env, withoutPage);
    return json({ error: "payment_unavailable" }, 502, cors);
  }

  await countHold(env, ip);
  const payments = created.map(({ group, session }) => ({
    shop: group.payee.slug,
    name: group.payee.name,
    account: group.payee.account,
    url: session.url,
    session: session.id,
    expires_at: session.expires_at,
    slugs: group.entries.map((entry) => entry.line.slug),
  }));
  return json({ payments, url: payments[0].url, session: payments[0].session, expires_at: payments[0].expires_at }, 200, cors);
}

// Who gets paid for an item:
//   - no shop, or a shop without an artist -> the collective (no fee);
//   - an artist's shop that is Open, Ready to sell and has a Stripe account ->
//     that account, with the platform fee;
//   - anything else -> null (not for sale online).
function payeeOf(item, env) {
  const shop = item.shop_id && typeof item.shop_id === "object" ? item.shop_id : null;
  if (!shop || shop.artist_id === null || shop.artist_id === undefined) {
    return { key: "house", account: null, slug: shop?.slug || "upsetxociety", name: shop?.name || env.HOUSE_SHOP_NAME || "UpsetXociety" };
  }
  const account = typeof shop.stripe_account_id === "string" ? shop.stripe_account_id : "";
  if (shop.status !== "open" || shop.ready_to_sell !== true || !ACCOUNT_ID.test(account)) return null;
  return { key: account, account, slug: shop.slug, name: shop.name || shop.slug };
}

// Browsers send an OPTIONS "pre-flight" request first, asking whether the
// real POST is allowed. Say yes only to allowed origins.
function preflight(origin, cors) {
  if (!origin) return new Response(null, { status: 403, headers: cors });
  return new Response(null, {
    status: 204,
    headers: {
      ...cors,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
    },
  });
}

// ---------------------------------------------------------------------------
// POST /release — cancel an unfinished checkout so its stock comes back sooner
// ---------------------------------------------------------------------------

// Only the buyer knows their checkout id (it is in the address of their Stripe
// page), and Stripe refuses to expire a checkout that was already paid, so this
// can never undo a sale. The stock itself is put back by the webhook, the one
// place that releases holds, so it can never be added back twice.
// `account` is set for an artist's page (it lives on the artist's Stripe account).
async function handleRelease(request, env) {
  const origin = allowedOrigin(request, env);
  const cors = corsHeaders(request, env);
  if (request.method === "OPTIONS") return preflight(origin, cors);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, cors);
  if (!origin) return json({ error: "origin_not_allowed" }, 403, cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request" }, 400, cors);
  }
  const session = typeof body?.session === "string" ? body.session : "";
  if (!/^cs_(test|live)_[A-Za-z0-9]{1,250}$/.test(session)) return json({ error: "bad_request" }, 400, cors);
  const account = body?.account ?? null;
  if (account !== null && !(typeof account === "string" && ACCOUNT_ID.test(account))) return json({ error: "bad_request" }, 400, cors);

  return json({ released: await expireStripeSession(env, session, account) }, 200, cors);
}

// Turns the request body into a clean list of { slug, quantity }, or null when
// it isn't a valid basket. The same slug twice is merged into one line.
function basketFrom(body) {
  if (!Array.isArray(body?.items) || !body.items.length) return null;
  const merged = new Map();
  for (const entry of body.items) {
    // Slugs are used exactly as sent (not trimmed): editors can enter slugs
    // with spaces, and Directus must match the stored value.
    const slug = typeof entry?.slug === "string" ? entry.slug : "";
    const quantity = entry?.quantity;
    if (!slug || slug.length > SLUG_MAX_LENGTH) return null;
    if (!Number.isInteger(quantity) || quantity < 1) return null;
    merged.set(slug, (merged.get(slug) || 0) + quantity);
  }
  if (merged.size > MAX_LINES) return null;
  const lines = [...merged].map(([slug, quantity]) => ({ slug, quantity }));
  return lines.every((line) => line.quantity <= MAX_QUANTITY) ? lines : null;
}

// Puts back every hold in `held`. Used when a basket can't be completed.
// A failure here is logged and skipped: stock stays too low (the safe side).
async function releaseAll(env, held) {
  for (const hold of [...held].reverse()) {
    try {
      const release = await adjustInventory(env, hold.id, hold.quantity);
      if (!release.ok) console.error("Releasing a hold failed", hold.id, release.reason);
    } catch (error) {
      console.error("Releasing a hold failed", hold.id, error);
    }
  }
}

// ---------------------------------------------------------------------------
// Webhooks — Stripe tells us what happened
// ---------------------------------------------------------------------------

// `connect: false` is the collective's own account (/stripe-webhook);
// `connect: true` is artists' accounts (/stripe-connect-webhook), which Stripe
// signs with a different secret and marks with `event.account`.
async function handleWebhook(request, env, { connect }) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  // Prove the message really comes from Stripe before trusting any of it.
  const payload = await request.text();
  const secret = connect ? env.STRIPE_CONNECT_WEBHOOK_SECRET : env.STRIPE_WEBHOOK_SECRET;
  const valid = await verifyStripeSignature(payload, request.headers.get("Stripe-Signature"), secret);
  if (!valid) return json({ error: "bad_signature" }, 400);

  const event = JSON.parse(payload);
  const handled = connect ? ["checkout.session.expired", "account.updated", "charge.refunded"] : ["checkout.session.expired"];
  // Everything else (a paid checkout, for example) needs no action: acknowledge it.
  if (!handled.includes(event.type)) return json({ received: true });
  if (connect && !(typeof event.account === "string" && ACCOUNT_ID.test(event.account))) return json({ received: true, ignored: true });

  // Stripe may deliver the same event twice. Skip events we've already finished.
  const seenKey = `event:${event.id}`;
  if (await env.EVENTS.get(seenKey)) return json({ received: true, duplicate: true });

  if (event.type === "checkout.session.expired") {
    const outcome = await releaseExpiredHolds(env, event);
    if (outcome) return outcome;
  } else if (event.type === "account.updated") {
    await syncShopReady(env, event.account);
  } else if (event.type === "charge.refunded") {
    // The collective's decision (22/11/2026): the 6% is kept when a sale is refunded.
    // Set REFUND_PLATFORM_FEE = "true" in wrangler.toml to give it back instead.
    if (String(env.REFUND_PLATFORM_FEE).toLowerCase() === "true") await refundPlatformFee(env, event);
  }

  // Only remember the whole event once everything in it is done.
  await env.EVENTS.put(seenKey, "1", { expirationTtl: EVENT_TTL_SECONDS });
  return json({ received: true });
}

// An unpaid checkout page expired: put back the holds stored on it.
// Returns a 500 response (so Stripe retries) if a line couldn't be put back.
async function releaseExpiredHolds(env, event) {
  for (const hold of holdsFrom(event.data?.object?.metadata?.holds)) {
    // Each line is remembered on its own once it's back, so if a later line
    // fails and Stripe retries the event, the earlier lines aren't added twice.
    const lineKey = `released:${event.id}:${hold.id}`;
    if (await env.EVENTS.get(lineKey)) continue;
    const release = await adjustInventory(env, hold.id, hold.quantity);
    // "missing" means the item is no longer visible to us (closed, deleted, or
    // its shop stopped selling), so there's nothing to put back. Any other
    // failure answers 500, which makes Stripe send the event again later.
    if (!release.ok && release.reason !== "missing") return json({ error: "retry" }, 500);
    await env.EVENTS.put(lineKey, "1", { expirationTtl: EVENT_TTL_SECONDS });
  }
  return null;
}

// The holds are stored on the checkout as "id:quantity,id:quantity".
// Anything that doesn't look like that is ignored.
function holdsFrom(value) {
  if (typeof value !== "string" || !value) return [];
  return value
    .split(",")
    .map((part) => {
      const index = part.lastIndexOf(":");
      const id = part.slice(0, index);
      const quantity = Number(part.slice(index + 1));
      return index > 0 && Number.isInteger(quantity) && quantity > 0 ? { id, quantity } : null;
    })
    .filter(Boolean);
}

// An artist's Stripe account changed: ask Stripe for its current state (events
// can arrive out of order, so the event's own copy may be stale) and set the
// shop's "Ready to sell" to match.
async function syncShopReady(env, accountId) {
  const shop = await readShopByAccount(env, accountId);
  if (!shop) return;
  await setShopReady(env, shop, await accountReady(env, accountId));
}

// Ready to sell = Stripe has switched on card payments for the artist's account
// (Accounts v2: configuration.merchant.capabilities.card_payments.status is "active").
async function accountReady(env, accountId) {
  const account = await stripeV2(env, "GET", `/v2/core/accounts/${accountId}?include=configuration.merchant`);
  return account?.configuration?.merchant?.capabilities?.card_payments?.status === "active";
}

async function setShopReady(env, shop, ready) {
  if (shop.ready_to_sell === ready) return;
  await directus(env, `/items/shops/${shop.id}?fields=id`, { method: "PATCH", body: JSON.stringify({ ready_to_sell: ready }) });
}

// A sale on an artist's account was refunded (fully or partly). Stripe does not
// give the application fee back by itself, so we refund the same share of the
// 6% (all of it for a full refund). This works out what is still owed from the
// totals, so a repeated or later event never refunds twice.
async function refundPlatformFee(env, event) {
  const charge = event.data?.object || {};
  const feeId = typeof charge.application_fee === "string" ? charge.application_fee : charge.application_fee?.id;
  if (!feeId || !/^fee_[A-Za-z0-9]{1,100}$/.test(feeId)) return;
  if (!(charge.amount > 0)) return;
  const fee = await stripe(env, "GET", `/v1/application_fees/${feeId}`);
  const owed = Math.min(fee.amount, Math.round((fee.amount * Math.min(charge.amount_refunded, charge.amount)) / charge.amount));
  const toRefund = owed - (fee.amount_refunded || 0);
  if (toRefund <= 0) return;
  await stripe(env, "POST", `/v1/application_fees/${feeId}/refunds`, new URLSearchParams({ amount: String(toRefund) }), {
    idempotencyKey: `fee-refund-${event.id}`,
  });
}

// ---------------------------------------------------------------------------
// GET /connect and /connect/done — an artist connects their Stripe account
// ---------------------------------------------------------------------------

async function handleConnect(request, env) {
  if (request.method !== "GET") return page(405, "Not allowed", "Open this link in your browser.");
  if (!(await underConnectLimit(env, request))) return page(429, "Too many tries", "Please wait an hour and try the link again.");
  const shop = await shopFromLink(request, env);
  if (!shop) return invalidLink();

  let account = shop.stripe_account_id || "";
  if (account) {
    // Already connected and able to take payments: nothing more to do here.
    // (Stopping here also means a leaked link can't reopen sign-up.)
    if (await accountReady(env, account)) {
      await setShopReady(env, shop, true);
      return connectedPage(env, shop);
    }
  } else {
    account = await createConnectedAccount(env, shop);
  }

  // Send the artist to Stripe's own sign-up pages for this account.
  const workerOrigin = new URL(request.url).origin;
  const query = linkQuery(shop);
  const link = await stripeV2(env, "POST", "/v2/core/account_links", {
    account,
    use_case: {
      type: "account_onboarding",
      account_onboarding: {
        refresh_url: `${workerOrigin}/connect?${query}`,
        return_url: `${workerOrigin}/connect/done?${query}`,
      },
    },
  });
  if (typeof link?.url !== "string" || !link.url.startsWith("https://connect.stripe.com/")) throw new Error("Stripe sent no sign-up link");
  return Response.redirect(link.url, 303);
}

async function handleConnectDone(request, env) {
  if (request.method !== "GET") return page(405, "Not allowed", "Open this link in your browser.");
  if (!(await underConnectLimit(env, request))) return page(429, "Too many tries", "Please wait an hour and try the link again.");
  const shop = await shopFromLink(request, env);
  if (!shop || !shop.stripe_account_id) return invalidLink();

  const ready = await accountReady(env, shop.stripe_account_id);
  await setShopReady(env, shop, ready);
  if (ready) return connectedPage(env, shop);
  const workerOrigin = new URL(request.url).origin;
  return page(
    200,
    "Almost there",
    "Stripe still needs something from you, or is still checking your details. Use the button to carry on where you left off. Your shop starts selling online as soon as Stripe is happy.",
    [{ href: `${workerOrigin}/connect?${linkQuery(shop)}`, label: "Continue with Stripe" }]
  );
}

// Reads the shop named in the link and checks the link's token. Returns null
// for anything wrong: unknown shop, the house shop, wrong or missing token.
async function shopFromLink(request, env) {
  const params = new URL(request.url).searchParams;
  const id = params.get("shop") || "";
  const token = params.get("token") || "";
  if (!UUID.test(id) || !UUID.test(token)) return null;
  const query = new URLSearchParams({
    "filter[id][_eq]": id,
    fields: "id,slug,name,artist_id,stripe_account_id,connect_token,ready_to_sell",
    limit: "1",
  });
  const rows = await directus(env, `/items/shops?${query}`);
  const shop = Array.isArray(rows) && rows.length ? rows[0] : null;
  if (!shop || shop.artist_id === null || shop.artist_id === undefined) return null;
  if (typeof shop.connect_token !== "string" || !timingSafeEqual(shop.connect_token.toLowerCase(), token.toLowerCase())) return null;
  if (shop.stripe_account_id && !ACCOUNT_ID.test(shop.stripe_account_id)) throw new Error("A shop has a malformed Stripe account id");
  return shop;
}

// Creates the artist's Stripe account, where the artist deals with Stripe
// directly: Stripe sets their card fees and collects them from the artist,
// Stripe covers losses, and the artist gets the full Stripe Dashboard. Then
// stores it on the shop, but only if the shop has no account yet. If two
// clicks race, the Idempotency-Key makes Stripe answer both with the same account.
async function createConnectedAccount(env, shop) {
  const body = {
    display_name: shop.name || shop.slug || "Artist shop",
    dashboard: "full",
    identity: { country: "gb" },
    configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
    // Stripe charges its card fees to the artist directly and covers losses. Fixed once set.
    defaults: { responsibilities: { fees_collector: "stripe", losses_collector: "stripe" } },
    metadata: { shop_id: shop.id, shop_slug: shop.slug || "" },
  };
  const created = await stripeV2(env, "POST", "/v2/core/accounts", body, { idempotencyKey: `connect-account-${shop.id}` });
  if (!ACCOUNT_ID.test(created?.id || "")) throw new Error("Stripe sent no account id");

  // Compare-and-set: only fills an EMPTY account field, so an existing account
  // is never replaced.
  const updated = await directus(env, "/items/shops?fields=id,stripe_account_id", {
    method: "PATCH",
    body: JSON.stringify({ query: { filter: { id: { _eq: shop.id }, stripe_account_id: { _null: true } } }, data: { stripe_account_id: created.id } }),
  });
  if (Array.isArray(updated) && updated.length === 1) return created.id;

  // Someone else stored an account first: carry on with that one.
  const again = await shopFromId(env, shop.id);
  if (again?.stripe_account_id && ACCOUNT_ID.test(again.stripe_account_id)) return again.stripe_account_id;
  throw new Error("Could not store the Stripe account on the shop");
}

async function shopFromId(env, id) {
  const query = new URLSearchParams({ "filter[id][_eq]": id, fields: "id,stripe_account_id,ready_to_sell", limit: "1" });
  const rows = await directus(env, `/items/shops?${query}`);
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function readShopByAccount(env, accountId) {
  const query = new URLSearchParams({ "filter[stripe_account_id][_eq]": accountId, fields: "id,ready_to_sell", limit: "1" });
  const rows = await directus(env, `/items/shops?${query}`);
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

function linkQuery(shop) {
  return new URLSearchParams({ shop: shop.id, token: shop.connect_token }).toString();
}

function invalidLink() {
  return page(404, "This link doesn't work", "Ask an admin for your shop's current Connect Stripe link.");
}

function connectedPage(env, shop) {
  const site = String(env.SITE_URL || "https://upset.live").replace(/\/$/, "");
  return page(
    200,
    "Your shop is connected",
    "Stripe can pay you for your sales. Manage payouts, refunds and your details in your own Stripe Dashboard.",
    [
      { href: "https://dashboard.stripe.com/", label: "Open your Stripe Dashboard" },
      { href: `${site}/shops/${encodeURIComponent(shop.slug || "")}`, label: "See your shop" },
    ]
  );
}

// Counts /connect visits per IP address, like the checkout hold limit.
async function underConnectLimit(env, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!ip || !env.EVENTS) return true;
  const key = `connect:${ip}`;
  const count = Number(await env.EVENTS.get(key)) || 0;
  if (count >= MAX_CONNECTS_PER_IP_HOUR) return false;
  await env.EVENTS.put(key, String(count + 1), { expirationTtl: 60 * 60 });
  return true;
}

// ---------------------------------------------------------------------------
// Directus — reading items and changing stock
// ---------------------------------------------------------------------------

// Calls the Directus API with this Worker's own token and returns `data`.
async function directus(env, path, init = {}) {
  if (!env.DIRECTUS_TOKEN) throw new Error("DIRECTUS_TOKEN is not set");
  const base = String(env.DIRECTUS_URL || "").replace(/\/$/, "");
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.DIRECTUS_TOKEN}`,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!response.ok) {
    // The query string is left out of the message, so slugs don't end up in logs.
    throw new Error(`Directus ${init.method || "GET"} ${path.split("?")[0]} failed with ${response.status}`);
  }
  if (response.status === 204) return null;
  const payload = await response.json();
  return payload?.data ?? null;
}

// Finds one item that is open to the public and marked "available", with its
// shop. Returns null when there's no such item.
// A product can be linked to a work (work_id). If the product's own title or
// photo is empty, the work's is used, the same way the website shows it.
async function readItem(env, slug) {
  const params = new URLSearchParams({
    "filter[slug][_eq]": slug,
    "filter[vault_classification][_eq]": "open_public",
    "filter[status][_eq]": "available",
    fields: [
      "id,slug,title,price,inventory,image_file_id,category_id.slug",
      "shop_id.id,shop_id.slug,shop_id.name,shop_id.status,shop_id.artist_id,shop_id.ready_to_sell,shop_id.stripe_account_id",
      "work_id.title,work_id.thumbnail_file_id",
    ].join(","),
    limit: "1",
  });
  const rows = await directus(env, `/items/vault_items?${params}`);
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  if (!row) return null;
  const work = row.work_id && typeof row.work_id === "object" ? row.work_id : null;
  return {
    ...row,
    title: row.title || work?.title || "",
    image_file_id: row.image_file_id || work?.thumbnail_file_id || null,
  };
}

// Reads an item's current stock.
//   a number   -> the stock count
//   null       -> the stock field is empty (treated as 0)
//   undefined  -> this Worker can't see the item any more (closed, private or deleted)
async function readInventory(env, id) {
  const params = new URLSearchParams({ "filter[id][_eq]": id, fields: "id,inventory", limit: "1" });
  const rows = await directus(env, `/items/vault_items?${params}`);
  if (!Array.isArray(rows) || !rows.length) return undefined;
  const value = rows[0].inventory;
  return value === null || value === undefined ? null : Number(value);
}

// Changes an item's stock by `delta` (negative to hold units, positive to put
// them back).
//
// This is a "compare-and-set": we read the stock (say 1), then tell Directus
// "set it to 0, but ONLY if it is still 1". If two buyers check out at the same
// moment, only one of those updates matches; the other gets nothing back,
// reads the new value (0) and is told it's sold out. That is what stops two
// people buying the last unit.
//
// Returns { ok: true, inventory } or { ok: false, reason, inventory }, where
// reason is "missing" (item not visible), "sold_out" (would go below 0; then
// `inventory` is what's left) or "conflict" (kept losing the race).
async function adjustInventory(env, id, delta) {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
    const current = await readInventory(env, id);
    if (current === undefined) return { ok: false, reason: "missing" };
    const next = (current ?? 0) + delta;
    if (next < 0) return { ok: false, reason: "sold_out", inventory: Math.max(0, current ?? 0) };

    // An empty field has to be matched with _null rather than _eq.
    const match = current === null ? { _null: true } : { _eq: current };
    // Directus "update by query": only rows matching the filter are changed,
    // and the changed rows come back. Zero rows back = someone beat us to it.
    const updated = await directus(env, "/items/vault_items?fields=id,inventory", {
      method: "PATCH",
      body: JSON.stringify({
        query: { filter: { id: { _eq: id }, inventory: match } },
        data: { inventory: next },
      }),
    });
    if (Array.isArray(updated) && updated.length === 1) return { ok: true, inventory: next };
  }
  return { ok: false, reason: "conflict" };
}

// ---------------------------------------------------------------------------
// Stripe — checkout pages, Connect and webhook signatures
// ---------------------------------------------------------------------------

// One Stripe API call with the platform key. `account` (acct_...) makes the
// call on an artist's connected account. Stripe takes form-encoded bodies.
// Throws on any error, with Stripe's message (never secrets) for the log.
async function stripe(env, method, path, params = null, { account = null, idempotencyKey = null } = {}) {
  if (!env.STRIPE_SECRET_KEY) throw new Error("STRIPE_SECRET_KEY is not set");
  const headers = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
  if (params) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (account) headers["Stripe-Account"] = account;
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const response = await fetch(`${STRIPE_API}${path}`, { method, headers, body: params || undefined });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(`Stripe ${method} ${path.split("?")[0]} failed with ${response.status}: ${result?.error?.message || "no message"}`);
    error.status = response.status;
    throw error;
  }
  return result;
}

// One Stripe API v2 call (JSON in and out, with a pinned Stripe-Version). Used for
// artists' accounts and sign-up links. Same error handling as stripe().
async function stripeV2(env, method, path, body = null, { idempotencyKey = null } = {}) {
  if (!env.STRIPE_SECRET_KEY) throw new Error("STRIPE_SECRET_KEY is not set");
  const headers = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Stripe-Version": env.STRIPE_V2_VERSION || STRIPE_V2_VERSION };
  if (body) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const response = await fetch(`${STRIPE_API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(`Stripe ${method} ${path.split("?")[0]} failed with ${response.status}: ${result?.error?.message || "no message"}`);
    error.status = response.status;
    throw error;
  }
  return result;
}

// The collective's share of an artist's page, in pence: PLATFORM_FEE_PERCENT of
// the page's total, rounded down (in the artist's favour). 0 for the house shop.
function platformFee(env, subtotal) {
  const percent = Number(env.PLATFORM_FEE_PERCENT ?? 0);
  if (!Number.isFinite(percent) || percent < 0 || percent > 50) throw new Error("PLATFORM_FEE_PERCENT must be between 0 and 50");
  return Math.floor((subtotal * percent) / 100);
}

// Creates one Stripe Checkout page for one shop's lines and returns it.
// House pages are made on the collective's account; an artist's page is made
// on the artist's account (a "direct charge") with the platform fee.
async function createStripeSession(env, group, returnOrigin, { basketId, number, total }) {
  const currency = String(env.CURRENCY || "gbp").toLowerCase();
  const artist = Boolean(group.payee.account);
  const params = new URLSearchParams();
  params.set("mode", "payment"); // a one-off payment, not a subscription
  // Which payment methods buyers see is set in the Stripe Dashboard (Settings ->
  // Payment methods); newer Stripe accounts refuse a list sent from here. Keep it
  // to cards, Apple Pay, Google Pay and Link there: bank debits can fail days later,
  // after the hold has gone.

  // One receipt line per basket line: the item's title at its Directus price.
  // Stripe wants amounts in pence, so £45.00 becomes 4500.
  let subtotal = 0;
  group.entries.forEach(({ line, item }, index) => {
    const prefix = `line_items[${index}]`;
    const unit = Math.round(Number(item.price) * 100);
    subtotal += unit * line.quantity;
    params.set(`${prefix}[quantity]`, String(line.quantity));
    params.set(`${prefix}[price_data][currency]`, currency);
    params.set(`${prefix}[price_data][unit_amount]`, String(unit));
    params.set(`${prefix}[price_data][product_data][name]`, item.title);
    params.set(`${prefix}[price_data][product_data][metadata][vault_item_id]`, item.id);
    // The item's photo on Stripe's page. Directus serves it publicly at /assets/<id> while the
    // item is open; only a well-formed file id is used, so nothing else can end up in the address.
    if (typeof item.image_file_id === "string" && /^[0-9a-f-]{36}$/i.test(item.image_file_id)) {
      const base = String(env.DIRECTUS_URL || "").replace(/\/$/, "");
      params.set(`${prefix}[price_data][product_data][images][0]`, `${base}/assets/${item.image_file_id}`);
    }
  });

  // Remember what we held: the webhook reads this back when the page expires.
  // Stripe allows 500 characters per value; MAX_LINES keeps us under.
  const holds = group.entries.map(({ line, item }) => `${item.id}:${line.quantity}`).join(",");
  if (holds.length > 500) throw new Error("The basket's holds don't fit on the checkout");
  for (const target of ["metadata", "payment_intent_data[metadata]"]) {
    params.set(`${target}[holds]`, holds);
    params.set(`${target}[basket]`, basketId);
    params.set(`${target}[shop]`, group.payee.slug || "");
    params.set(`${target}[payment]`, `${number}/${total}`);
  }

  // The collective's 6% of an artist's sale.
  if (artist) {
    const fee = platformFee(env, subtotal);
    if (fee > 0 && fee < subtotal) params.set("payment_intent_data[application_fee_amount]", String(fee));
  }

  // When the page (and so the hold) runs out.
  params.set("expires_at", String(Math.floor(Date.now() / 1000) + HOLD_SECONDS));

  // Where Stripe sends the buyer afterwards. {CHECKOUT_SESSION_ID} is filled
  // in by Stripe. returnOrigin is our own (allow-listed) site address, so
  // local testing comes back to localhost and the live site to upset.live.
  // A basket with several shops goes to /order/next, which opens the next page.
  const after = total > 1 ? "/order/next" : "/order/complete";
  params.set("success_url", `${returnOrigin}${after}?session_id={CHECKOUT_SESSION_ID}`);
  params.set("cancel_url", `${returnOrigin}/basket`);

  // Ask for a delivery address when anything on this page is physical. A page of
  // digital releases skips it. The optional shipping rate lives on the
  // collective's account, so it is only added to house pages (artists include
  // postage in their prices).
  const digital = listFrom(env.DIGITAL_CATEGORIES);
  if (group.entries.some(({ item }) => !digital.includes(item.category_id?.slug))) {
    listFrom(env.SHIPPING_COUNTRIES || "GB").forEach((country, index) => {
      params.set(`shipping_address_collection[allowed_countries][${index}]`, country.toUpperCase());
    });
    if (env.SHIPPING_RATE_ID && !artist) params.set("shipping_options[0][shipping_rate]", env.SHIPPING_RATE_ID);
  }

  const session = await stripe(env, "POST", "/v1/checkout/sessions", params, { account: group.payee.account });
  if (!session?.url) throw new Error("Stripe session has no url");
  return session;
}

// Asks Stripe to expire an open checkout. true = expired now (Stripe will send
// the "expired" webhook); false = it was already paid, already expired or unknown.
async function expireStripeSession(env, id, account = null) {
  try {
    await stripe(env, "POST", `/v1/checkout/sessions/${id}/expire`, null, { account });
    return true;
  } catch (error) {
    if (error.status === 400 || error.status === 404) return false;
    throw error;
  }
}

// Checks that a webhook really came from Stripe.
//
// Stripe signs each webhook with the endpoint's secret (whsec_...) and sends
// the signature in a header like "t=1700000000,v1=5257a8...". The signature
// is an HMAC-SHA256 of "<t>.<the raw request body>". We compute the same
// value with our copy of the secret and compare. A wrong secret, an edited
// body or an old timestamp all fail.
async function verifyStripeSignature(payload, header, secret) {
  if (!header || !secret) return false;

  // Split the header into its t= (timestamp) and v1= (signature) parts.
  let timestamp = "";
  const signatures = [];
  for (const part of header.split(",")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key === "t") timestamp = value;
    if (key === "v1") signatures.push(value);
  }
  if (!/^\d+$/.test(timestamp) || !signatures.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${payload}`));
  const expected = [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return signatures.some((signature) => timingSafeEqual(signature, expected));
}

// Compares two strings in a way that takes the same time however many
// characters match, so an attacker can't guess a signature by timing us.
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

// ---------------------------------------------------------------------------
// Abuse limits and small helpers
// ---------------------------------------------------------------------------

// Every started checkout holds stock for ~30 minutes, so a script could make
// the whole Marketplace look sold out just by checking out over and over. We
// count open checkouts per IP address (in the EVENTS store) and refuse more than
// MAX_HOLDS_PER_IP at a time. It's approximate, which is fine for this.
async function underHoldLimit(env, ip) {
  const limit = Number(env.MAX_HOLDS_PER_IP || 5);
  if (!ip || !env.EVENTS || !(limit > 0)) return true;
  const count = Number(await env.EVENTS.get(`holds:${ip}`)) || 0;
  return count < limit;
}

// Adds one to this IP address's checkout count. The count clears itself once
// the holds would have expired.
async function countHold(env, ip) {
  if (!ip || !env.EVENTS) return;
  const key = `holds:${ip}`;
  const count = Number(await env.EVENTS.get(key)) || 0;
  await env.EVENTS.put(key, String(count + 1), { expirationTtl: HOLD_SECONDS });
}

// "a, b,c" -> ["a", "b", "c"]. Used for the comma-separated settings in wrangler.toml.
function listFrom(value) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Returns the request's Origin (the site that sent it) if it's on the
// ALLOWED_ORIGINS list in wrangler.toml, otherwise null.
function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  return origin && listFrom(env.ALLOWED_ORIGINS).includes(origin) ? origin : null;
}

// CORS headers tell the browser which site may read our answer. Only an
// allowed origin gets the header; any other site's page can't use the Worker.
function corsHeaders(request, env) {
  const origin = allowedOrigin(request, env);
  return origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : { Vary: "Origin" };
}

// Builds a JSON response. "no-store" stops anything caching a checkout answer.
function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

// A small HTML page for the Connect Stripe links (artists open them in a browser).
function page(status, title, message, links = []) {
  const escape = (text) =>
    String(text).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const buttons = links.map((link) => `<p><a href="${escape(link.href)}">${escape(link.label)} →</a></p>`).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)} · UpsetXociety</title><style>body{font-family:Georgia,serif;background:#111;color:#f0f0f0;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5}a{color:aliceblue}</style></head><body><h1>${escape(title)}</h1><p>${escape(message)}</p>${buttons}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
    },
  });
}
