// Starting a Stripe checkout from the browser.
//
// The browser never talks to Stripe's API or writes to Directus directly. It
// sends the basket (slugs and quantities) to the checkout Worker
// (workers/checkout). The Worker reads prices, stock and shops from Directus,
// holds the stock and answers with Stripe's hosted payment pages: one page per
// shop, because each artist is paid into their own Stripe account.
//
// One basket, one Checkout button: the buyer goes through the pages in order
// ("Payment 1 of 2"). After each payment Stripe sends them to /order/next,
// which marks that page paid and opens the next one (see OrderPage).
//
// VITE_CHECKOUT_ENDPOINT is the Worker's address. When it isn't set, the site
// shows no "Add to basket" buttons and items stay "Request information" only.

import { contactEmail } from "./forms";

const endpoint = (import.meta.env.VITE_CHECKOUT_ENDPOINT || "").replace(/\/$/, "");

export const checkoutEnabled = Boolean(endpoint);

// The same limit as the Worker (workers/checkout/src/index.js).
export const MAX_SHOPS = 5;

// Only ever follow a link to Stripe's own checkout pages, whatever comes back.
const STRIPE_CHECKOUT_ORIGIN = "https://checkout.stripe.com";

// The checkout the visitor last started and hasn't finished (see savePending).
// v1 held a single page; v2 holds one page per shop. A v1 entry is still read.
const PENDING_KEY = "upset-checkout-pending-v2";
const OLD_PENDING_KEY = "upset-checkout-pending-v1";

// What the visitor sees for errors that don't name items. Sold-out and
// unavailable items are explained on the basket page, which knows their titles.
const messages = {
  too_many_holds: "You have several checkouts open. Finish or close one, or try again in 30 minutes.",
  too_many_shops: `Your basket has items from more than ${MAX_SHOPS} shops. Remove some and check out the rest first.`,
  payment_unavailable: "Payments aren't available right now. Please try again in a few minutes.",
  sold_out: "Something in your basket has just sold out.",
  not_available: "Something in your basket isn't available any more.",
};
const fallbackMessage = `Checkout couldn't start. Please try again, or write to ${contactEmail}.`;

// Thrown when checkout can't start. `code` is the Worker's error code;
// `available` ({ slug: units left }) and `unavailable` ([slug]) name the lines.
export class CheckoutError extends Error {
  constructor(code, details = {}) {
    super(messages[code] || fallbackMessage);
    this.code = code || "unknown";
    this.available = details.available && typeof details.available === "object" ? details.available : {};
    this.unavailable = Array.isArray(details.unavailable) ? details.unavailable : [];
  }
}

async function post(path, body) {
  let response;
  try {
    response = await fetch(`${endpoint}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    // Network failure: offline, or the Worker can't be reached.
    throw new CheckoutError("network");
  }
  const result = await response.json().catch(() => null);
  return { response, result };
}

const isStripeUrl = (url) => typeof url === "string" && url.startsWith(`${STRIPE_CHECKOUT_ORIGIN}/`);
const isAccount = (value) => typeof value === "string" && /^acct_[A-Za-z0-9]{1,100}$/.test(value);

// A fingerprint of a list of { slug, quantity }, to tell whether the basket
// changed since the last checkout.
export function basketSignature(lines) {
  return lines
    .map((line) => `${line.slug}\u0000${line.quantity}`)
    .sort()
    .join("\u0001");
}

// Starts a checkout for `lines` ([{ slug, quantity, title }]) and sends the
// browser to the first payment page. Throws a CheckoutError when it can't.
export async function startCheckout(lines) {
  if (!endpoint) throw new CheckoutError("disabled");
  const { response, result } = await post("/checkout", { items: lines.map(({ slug, quantity }) => ({ slug, quantity })) });
  if (!response.ok) throw new CheckoutError(result?.error, result || {});

  // Older Workers answer a single page ({ url, session, expires_at }).
  const pages = Array.isArray(result?.payments) && result.payments.length ? result.payments : [{ url: result?.url, session: result?.session, slugs: lines.map((line) => line.slug) }];
  if (!pages.every((page) => isStripeUrl(page.url) && typeof page.session === "string")) throw new CheckoutError("bad_response");

  const bySlug = new Map(lines.map((line) => [line.slug, line]));
  const plan = {
    expiresAt: Number(result.expires_at),
    payments: pages.map((page) => ({
      shop: typeof page.shop === "string" ? page.shop : "",
      name: typeof page.name === "string" ? page.name : "",
      account: isAccount(page.account) ? page.account : null,
      url: page.url,
      session: page.session,
      paid: false,
      lines: (Array.isArray(page.slugs) ? page.slugs : [])
        .filter((slug) => bySlug.has(slug))
        .map((slug) => ({ slug, quantity: bySlug.get(slug).quantity, title: bySlug.get(slug).title || slug })),
    })),
  };
  savePending(plan);
  // A full page change (not a React Router <Link>): Stripe's page is another site.
  window.location.assign(plan.payments[0].url);
}

// Asks the Worker to cancel every unpaid page of a checkout, so the stock they
// hold comes back within seconds instead of after 30 minutes. Never throws: a
// failure only means the stock comes back when the pages run out on their own.
// Returns true when at least one page was cancelled.
export async function releaseCheckout(plan) {
  if (!endpoint || !plan) return false;
  let released = false;
  for (const payment of unpaidPayments(plan)) {
    try {
      const { response, result } = await post("/release", { session: payment.session, account: payment.account });
      released = released || (response.ok && result?.released === true);
    } catch {
      // Leave it to expire.
    }
  }
  return released;
}

// --- The unfinished checkout -------------------------------------------------
// While a checkout is open, its stock is held for this visitor. If they come
// back to the basket without paying everything, the basket page uses this to
// send them on to the next unpaid page (basket unchanged) or to cancel the
// unpaid pages before starting a new checkout (basket changed), so they never
// compete with their own hold.

function savePending(plan) {
  try {
    window.localStorage.setItem(PENDING_KEY, JSON.stringify(plan));
    window.localStorage.removeItem(OLD_PENDING_KEY);
  } catch {
    // Not saved: the old holds simply run out after 30 minutes.
  }
}

function readStored() {
  const stored = JSON.parse(window.localStorage.getItem(PENDING_KEY) || "null");
  if (stored) return stored;
  // A single-page checkout saved by the previous version of the site.
  const old = JSON.parse(window.localStorage.getItem(OLD_PENDING_KEY) || "null");
  if (!old) return null;
  return { expiresAt: old.expiresAt, payments: [{ shop: "", name: "", account: null, url: old.url, session: old.session, paid: false, lines: [] }], signature: old.signature };
}

// Returns the plan { expiresAt, payments: [{ shop, name, account, url, session,
// paid, lines }] } or null. A checkout that has run out is forgotten (its
// unpaid items stay in the basket and their stock comes back).
export function getPendingCheckout() {
  try {
    const plan = readStored();
    if (!plan || !Array.isArray(plan.payments) || !plan.payments.length) return null;
    if (!plan.payments.every((payment) => isStripeUrl(payment.url))) return null;
    if (!(Number(plan.expiresAt) * 1000 > Date.now())) {
      clearPendingCheckout();
      return null;
    }
    return plan;
  } catch {
    return null;
  }
}

export function clearPendingCheckout() {
  try {
    window.localStorage.removeItem(PENDING_KEY);
    window.localStorage.removeItem(OLD_PENDING_KEY);
  } catch {
    // Nothing stored.
  }
}

export const unpaidPayments = (plan) => (plan ? plan.payments.filter((payment) => !payment.paid) : []);

// The fingerprint of what is still to pay, compared with the basket's.
export function pendingSignature(plan) {
  if (plan?.signature) return plan.signature; // a v1 checkout
  return basketSignature(unpaidPayments(plan).flatMap((payment) => payment.lines));
}

// Stripe sent the buyer back after paying the page `session`. Marks it paid and
// returns { plan, payment, next, number, total } (next = the next unpaid page,
// or null when everything is paid), or null if this checkout isn't known here.
// Safe to call twice for the same session.
export function markPaid(session) {
  let plan;
  try {
    plan = readStored();
  } catch {
    return null;
  }
  const index = plan?.payments?.findIndex((payment) => payment.session === session) ?? -1;
  if (index < 0) return null;
  plan.payments[index].paid = true;
  savePending(plan);
  const next = plan.payments.find((payment) => !payment.paid) || null;
  const stillOpen = Number(plan.expiresAt) * 1000 > Date.now();
  return {
    plan,
    payment: plan.payments[index],
    next: next && stillOpen ? next : null,
    expired: Boolean(next) && !stillOpen,
    number: next ? plan.payments.indexOf(next) + 1 : plan.payments.length,
    total: plan.payments.length,
  };
}
