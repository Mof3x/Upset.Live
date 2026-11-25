// Offline simulation of workers/checkout/src/index.js. Nothing here touches the network:
// it fakes Directus (with the Checkout Worker policy's visibility rule), Stripe and the
// EVENTS store, then drives every path: CORS, validation, holds, races, failures and webhooks.
//
// Run from the repo root (Node 20 or newer):  node workers/checkout/test/checkout.sim.mjs
// Run it after every change to the Worker. Exit code 0 means every check passed.

import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

const workerUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../src/index.js", import.meta.url).href;
const worker = (await import(workerUrl)).default;

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name} ${detail}`);
  }
}

// ------------------------------------------------------------- fake services

const TOKEN = "test-directus-token";
const STRIPE_KEY = "sk_test_fake";
const WEBHOOK_SECRET = "whsec_fake";

let items;
let stripeCalls;
let stripeMode; // "ok" | "fail"
let beforePatch; // (item) => void, lets a test change stock between read and update
let directusDown; // "patch" | "all" | null
let directusLog;
let onStripe; // () => void, runs whenever Stripe is called
let sessions; // Stripe checkout sessions created so far: id -> { status }
let expireCalls; // ids the Worker asked Stripe to expire
let shops; // the Directus shops collection
let sessionAccounts; // the Stripe-Account header of each created session (null = the collective)
let accounts; // fake connected accounts: id -> { charges_enabled, details_submitted }
let accountCreates; // POST /v1/accounts calls: { params, key }
let accountLinks; // POST /v1/account_links params
let fees; // application fees: id -> { amount, amount_refunded }
let feeRefunds; // POST /v1/application_fees/:id/refunds: { id, amount, key }
const WORKER_ORIGIN = "https://checkout.test";
const CONNECT_SECRET = "whsec_connect_fake";

function resetWorld() {
  items = [
    { id: "i-print", slug: "night-print", title: "Night Print", price: "45.00", inventory: 3, image_file_id: "0b5e9d2a-6c1f-4f6e-9a6b-2f1d3c4b5a69", status: "available", vault_classification: "open_public", category_id: { slug: "prints" } },
    { id: "i-oneoff", slug: "Fruits and Goddess ", title: "Fruits and Goddess", price: "150.00", inventory: 1, status: "available", vault_classification: "open_public", category_id: { slug: "originals" } },
    { id: "i-cents", slug: "cents", title: "Cents", price: "12.34", inventory: 5, image_file_id: "../../evil", status: "available", vault_classification: "open_public", category_id: { slug: "prints" } },
    { id: "i-digital", slug: "digital-ep", title: "Digital EP", price: "7.00", inventory: 100, status: "available", vault_classification: "open_public", category_id: { slug: "music-digital-releases" } },
    { id: "i-noprice", slug: "no-price", title: "No Price", price: null, inventory: 4, status: "available", vault_classification: "open_public", category_id: { slug: "prints" } },
    { id: "i-zero", slug: "zero-stock", title: "Zero", price: "20.00", inventory: 0, status: "available", vault_classification: "open_public", category_id: { slug: "prints" } },
    { id: "i-null", slug: "null-stock", title: "Null", price: "20.00", inventory: null, status: "available", vault_classification: "open_public", category_id: { slug: "prints" } },
    { id: "i-archived", slug: "archived", title: "Archived", price: "20.00", inventory: 2, status: "archived", vault_classification: "open_public", category_id: { slug: "prints" } },
    { id: "i-closed", slug: "closed", title: "Closed", price: "20.00", inventory: 2, status: "available", vault_classification: "closed_collective", category_id: { slug: "prints" } },
    // Artist shops (Marketplace stage 3)
    { id: "i-gor", slug: "gor-print", title: "Gor Print", price: "30.00", inventory: 5, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-gor" },
    { id: "i-gor-zine", slug: "gor-zine", title: "Gor Zine", price: "8.33", inventory: 5, status: "available", vault_classification: "open_public", category_id: { slug: "publications" }, shop: "s-gor" },
    { id: "i-mofe", slug: "mofe-tee", title: "Mofe Tee", price: "25.00", inventory: 4, status: "available", vault_classification: "open_public", category_id: { slug: "apparel" }, shop: "s-mofe" },
    { id: "i-draft", slug: "draft-thing", title: "Draft Thing", price: "10.00", inventory: 4, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-draft" },
    { id: "i-notready", slug: "not-ready", title: "Not Ready", price: "10.00", inventory: 4, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-notready" },
    { id: "i-house2", slug: "house-labelled", title: "House Labelled", price: "5.00", inventory: 4, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-house" },
    { id: "i-a1", slug: "a1", title: "A1", price: "1.00", inventory: 9, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-a1" },
    { id: "i-a2", slug: "a2", title: "A2", price: "1.00", inventory: 9, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-a2" },
    { id: "i-a3", slug: "a3", title: "A3", price: "1.00", inventory: 9, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-a3" },
    { id: "i-a4", slug: "a4", title: "A4", price: "1.00", inventory: 9, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-a4" },
    // A product linked to a work, with no title or photo of its own: the work's are used.
    { id: "i-work", slug: "from-a-work", title: "", price: "60.00", inventory: 2, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, work: { title: "Siesta", thumbnail_file_id: "1a2b3c4d-1111-4222-8333-444455556666" } },
    { id: "i-work2", slug: "own-title", title: "Own Title", price: "5.00", inventory: 2, image_file_id: "9a2b3c4d-1111-4222-8333-444455556666", status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, work: { title: "Work Title", thumbnail_file_id: "1a2b3c4d-1111-4222-8333-444455556666" } },
    { id: "i-a5", slug: "a5", title: "A5", price: "1.00", inventory: 9, status: "available", vault_classification: "open_public", category_id: { slug: "prints" }, shop: "s-a5" },
  ];
  const shop = (id, slug, artist, extra = {}) => ({ id, slug, name: slug.toUpperCase(), status: "open", artist_id: artist, ready_to_sell: true, stripe_account_id: `acct_${slug.replace(/-/g, "")}`, connect_token: null, ...extra });
  shops = [
    shop("s-house", "upsetxociety", null, { stripe_account_id: null }),
    shop("s-gor", "gor-goods", "artist-gor", { name: "Gor Goods", stripe_account_id: "acct_gor1" }),
    shop("s-mofe", "mofe", "artist-mofe", { stripe_account_id: "acct_mofe1" }),
    shop("s-draft", "drafty", "artist-d", { status: "draft" }),
    shop("s-notready", "notready", "artist-n", { ready_to_sell: false }),
    ...[1, 2, 3, 4, 5].map((n) => shop(`s-a${n}`, `a${n}-shop`, `artist-a${n}`)),
    // Connect onboarding fixtures
    shop("11111111-1111-4111-8111-111111111111", "new-shop", "artist-new", { stripe_account_id: null, ready_to_sell: false, status: "draft", connect_token: "22222222-2222-4222-8222-222222222222" }),
    shop("33333333-3333-4333-8333-333333333333", "done-shop", "artist-done", { stripe_account_id: "acct_done1", ready_to_sell: false, connect_token: "44444444-4444-4444-8444-444444444444" }),
    shop("55555555-5555-4555-8555-555555555555", "upsetxociety-house-link", null, { stripe_account_id: null, connect_token: "66666666-6666-4666-8666-666666666666" }),
  ];
  sessionAccounts = [];
  accounts = new Map([
    ["acct_gor1", { charges_enabled: true, details_submitted: true }],
    ["acct_mofe1", { charges_enabled: true, details_submitted: true }],
    ["acct_done1", { charges_enabled: true, details_submitted: true }],
  ]);
  accountCreates = [];
  accountLinks = [];
  fees = new Map();
  feeRefunds = [];
  stripeCalls = [];
  stripeMode = "ok";
  beforePatch = null;
  directusDown = null;
  directusLog = [];
  onStripe = null;
  sessions = new Map();
  expireCalls = [];
}

const item = (id) => items.find((entry) => entry.id === id);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// The Checkout Worker policy only sees open_public items whose shop is the house shop
// or a shop that is ready to sell (Directus rule #102 after mk3).
const shopOf = (entry) => shops.find((candidate) => candidate.id === entry.shop) || null;
const visible = () =>
  items.filter((entry) => {
    if (entry.vault_classification !== "open_public") return false;
    const shop = shopOf(entry);
    return !shop || shop.artist_id === null || shop.ready_to_sell === true;
  });

function pick(entry, fields) {
  const out = {};
  for (const field of fields) {
    if (field === "category_id.slug") out.category_id = { slug: entry.category_id?.slug };
    else if (field.startsWith("work_id.")) {
      if (!entry.work) out.work_id = null;
      else out.work_id = { ...(out.work_id || {}), [field.slice(8)]: entry.work[field.slice(8)] ?? null };
    } else if (field.startsWith("shop_id.")) {
      const shop = shopOf(entry);
      if (!shop) out.shop_id = null;
      else if (out.shop_id !== null) out.shop_id = { ...(out.shop_id || {}), [field.slice(8)]: shop[field.slice(8)] ?? null };
    } else out[field] = entry[field] ?? null;
  }
  return out;
}

function matchesFilter(entry, filter) {
  return Object.entries(filter).every(([field, rule]) => {
    if ("_eq" in rule) return entry[field] === rule._eq;
    if ("_null" in rule) return (entry[field] === null) === rule._null;
    throw new Error(`unsupported filter ${JSON.stringify(rule)}`);
  });
}

async function fakeDirectus(url, init) {
  await tick(); // let parallel requests interleave like real network calls
  directusLog.push(`${init.method || "GET"} ${url.pathname}`);
  if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return jsonResponse({ errors: [{ message: "no" }] }, 401);
  if (directusDown === "all") return jsonResponse({ errors: [] }, 503);
  if (url.pathname.startsWith("/items/shops")) return fakeShops(url, init);
  if (url.pathname !== "/items/vault_items") return jsonResponse({ errors: [] }, 404);

  const fields = (url.searchParams.get("fields") || "").split(",").filter(Boolean);

  if ((init.method || "GET") === "GET") {
    const filter = {};
    for (const [key, value] of url.searchParams) {
      const found = key.match(/^filter\[(\w+)\]\[_eq\]$/);
      if (found) filter[found[1]] = { _eq: value };
    }
    const limit = Number(url.searchParams.get("limit") || 100);
    const rows = visible().filter((entry) => matchesFilter(entry, filter)).slice(0, limit);
    return jsonResponse({ data: rows.map((entry) => pick(entry, fields)) });
  }

  if (init.method === "PATCH") {
    if (directusDown === "patch") return jsonResponse({ errors: [] }, 503);
    const body = JSON.parse(init.body);
    if (!body.query?.filter || !body.data || Object.keys(body.data).join() !== "inventory") {
      return jsonResponse({ errors: [{ message: "policy allows inventory only" }] }, 403);
    }
    if (body.data.inventory < 0) return jsonResponse({ errors: [{ message: "validation" }] }, 400);
    const target = visible().find((entry) => entry.id === body.query.filter.id?._eq);
    if (beforePatch && target) beforePatch(target);
    const rows = visible().filter((entry) => matchesFilter(entry, body.query.filter));
    rows.forEach((entry) => {
      entry.inventory = body.data.inventory;
    });
    return jsonResponse({ data: rows.map((entry) => pick(entry, fields)) });
  }
  return jsonResponse({ errors: [] }, 405);
}

// The shops collection, as the Checkout Worker policy sees it after mk3: read every
// shop; update only stripe_account_id and ready_to_sell, and only on artist shops.
async function fakeShops(url, init) {
  const method = init.method || "GET";
  const fields = (url.searchParams.get("fields") || "").split(",").filter(Boolean);
  const pickShop = (shop) => Object.fromEntries(fields.map((field) => [field, shop[field] ?? null]));
  if (method === "GET") {
    let rows = shops;
    for (const [key, value] of url.searchParams) {
      const found = key.match(/^filter\[(\w+)\]\[_eq\]$/);
      if (found) rows = rows.filter((shop) => shop[found[1]] === value);
    }
    return jsonResponse({ data: rows.slice(0, Number(url.searchParams.get("limit") || 100)).map(pickShop) });
  }
  if (method !== "PATCH") return jsonResponse({ errors: [] }, 405);
  const body = JSON.parse(init.body);
  const data = body.data || body;
  if (Object.keys(data).some((key) => !["stripe_account_id", "ready_to_sell"].includes(key))) return jsonResponse({ errors: [{ message: "field not allowed" }] }, 403);
  const single = url.pathname.match(/^\/items\/shops\/(.+)$/);
  let targets;
  if (single) targets = shops.filter((shop) => shop.id === single[1]);
  else {
    const filter = body.query?.filter || {};
    targets = shops.filter((shop) => matchesFilter(shop, filter));
  }
  if (targets.some((shop) => shop.artist_id === null)) return jsonResponse({ errors: [{ message: "house shop is not editable" }] }, 403);
  targets.forEach((shop) => Object.assign(shop, data));
  if (single) return jsonResponse({ data: targets[0] ? pickShop(targets[0]) : null });
  return jsonResponse({ data: targets.map(pickShop) });
}

async function fakeStripe(url, init) {
  await tick();
  if (init.headers?.Authorization !== `Bearer ${STRIPE_KEY}`) return jsonResponse({ error: { message: "bad key" } }, 401);
  const acting = init.headers?.["Stripe-Account"] || null;
  const method = init.method || "GET";
  if (url.pathname.startsWith("/v2/") && !/^\d{4}-\d{2}-\d{2}\.\w+$/.test(init.headers?.["Stripe-Version"] || "")) {
    return jsonResponse({ error: { message: "v2 needs a Stripe-Version" } }, 400);
  }
  if (url.pathname === "/v2/core/accounts" && method === "POST") {
    const params = JSON.parse(String(init.body));
    const key = init.headers["Idempotency-Key"];
    const previous = accountCreates.find((entry) => entry.key === key);
    accountCreates.push({ params, key });
    if (stripeMode === "fail") return jsonResponse({ error: { message: "accounts down" } }, 500);
    const id = previous ? previous.id : `acct_new${accountCreates.length}`;
    accountCreates[accountCreates.length - 1].id = id;
    if (!accounts.has(id)) accounts.set(id, { charges_enabled: false, details_submitted: false });
    return jsonResponse({ id });
  }
  const account = url.pathname.match(/^\/v2\/core\/accounts\/(acct_\w+)$/);
  if (account && method === "GET") {
    const found = accounts.get(account[1]);
    if (!found) return jsonResponse({ error: { message: "no such account" } }, 404);
    // v2 shape: card payments are "active" once Stripe allows charges.
    const status = found.charges_enabled && found.details_submitted ? "active" : "restricted";
    return jsonResponse({ id: account[1], configuration: { merchant: { capabilities: { card_payments: { status } } } } });
  }
  if (url.pathname === "/v2/core/account_links") {
    const body = JSON.parse(String(init.body));
    const onboarding = body.use_case?.account_onboarding || {};
    accountLinks.push({ get: (key) => ({ account: body.account, type: body.use_case?.type, return_url: onboarding.return_url, refresh_url: onboarding.refresh_url, configurations: (onboarding.configurations || []).join() })[key] });
    return jsonResponse({ url: `https://connect.stripe.com/setup/s/${body.account}/x` });
  }
  const fee = url.pathname.match(/^\/v1\/application_fees\/(fee_\w+)(\/refunds)?$/);
  if (fee) {
    const found = fees.get(fee[1]);
    if (!found) return jsonResponse({ error: { message: "no such fee" } }, 404);
    if (!fee[2]) return jsonResponse({ id: fee[1], ...found });
    const params = new URLSearchParams(String(init.body));
    const amount = Number(params.get("amount"));
    if (found.amount_refunded + amount > found.amount) return jsonResponse({ error: { message: "too much" } }, 400);
    found.amount_refunded += amount;
    feeRefunds.push({ id: fee[1], amount, key: init.headers["Idempotency-Key"] });
    return jsonResponse({ id: `fr_${feeRefunds.length}`, amount });
  }
  const expire = url.pathname.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/);
  if (expire) {
    expireCalls.push(expire[1]);
    if (stripeMode === "down") return jsonResponse({ error: { message: "stripe down" } }, 500);
    const session = sessions.get(expire[1]);
    if (session && session.account !== acting) return jsonResponse({ error: { message: "No such checkout.session" } }, 404);
    if (!session || session.status !== "open") return jsonResponse({ error: { message: "This Checkout Session is not open." } }, 400);
    session.status = "expired";
    return jsonResponse({ id: expire[1], status: "expired" });
  }
  const params = new URLSearchParams(String(init.body));
  stripeCalls.push(params);
  sessionAccounts.push(acting);
  if (onStripe) onStripe();
  if (stripeMode === "fail") return jsonResponse({ error: { message: "card_declined style failure" } }, 400);
  const id = `cs_test_${stripeCalls.length}abc`;
  sessions.set(id, { status: "open", account: acting });
  return jsonResponse({ id, url: `https://checkout.stripe.com/c/pay/${id}`, expires_at: Number(params.get("expires_at")) });
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname === "cms.test") return fakeDirectus(url, init);
  if (url.hostname === "api.stripe.com") return fakeStripe(url, init);
  throw new Error(`unexpected fetch ${url}`);
};

function makeKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      await tick();
      return store.has(key) ? store.get(key).value : null;
    },
    async put(key, value, options = {}) {
      await tick();
      store.set(key, { value, ttl: options.expirationTtl });
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    DIRECTUS_URL: "https://cms.test/",
    ALLOWED_ORIGINS: "https://upset.live, http://localhost:5173",
    CURRENCY: "gbp",
    SHIPPING_COUNTRIES: "GB",
    DIGITAL_CATEGORIES: "music-digital-releases",
    MAX_HOLDS_PER_IP: "5",
    STRIPE_SECRET_KEY: STRIPE_KEY,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_CONNECT_WEBHOOK_SECRET: CONNECT_SECRET,
    PLATFORM_FEE_PERCENT: "6",
    REFUND_PLATFORM_FEE: "true",
    SITE_URL: "https://upset.live",
    DIRECTUS_TOKEN: TOKEN,
    EVENTS: makeKv(),
    ...overrides,
  };
}

// --------------------------------------------------------------- request helpers

async function call(env, { method = "POST", path = "/checkout", origin = "https://upset.live", ip = "1.1.1.1", body, rawBody, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (origin) init.headers.Origin = origin;
  if (ip) init.headers["CF-Connecting-IP"] = ip;
  if (rawBody !== undefined) init.body = rawBody;
  else if (body !== undefined) init.body = JSON.stringify(body);
  const response = await worker.fetch(new Request(`${WORKER_ORIGIN}${path}`, init), env);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // empty body (OPTIONS)
  }
  return { status: response.status, headers: response.headers, json, text };
}

function signed(payload, { secret = WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return `t=${timestamp},v1=${signature}`;
}

// An expired-checkout event carrying the holds string the Worker stored ("id:qty,id:qty").
function expiredEvent(id, holds, type = "checkout.session.expired") {
  return JSON.stringify({ id, type, data: { object: { id: "cs_test_x", metadata: holds ? { holds } : {} } } });
}

async function webhook(env, payload, signature) {
  return call(env, { path: "/stripe-webhook", origin: null, ip: null, rawBody: payload, headers: signature ? { "Stripe-Signature": signature } : {} });
}

// A basket body: basket(["night-print", 2], ["cents", 1]) -> { items: [{ slug, quantity }, ...] }
const basket = (...lines) => ({ items: lines.map(([slug, quantity = 1]) => ({ slug, quantity })) });

// ------------------------------------------------------------------- scenarios

// CORS and routing
resetWorld();
{
  const env = makeEnv();
  let r = await call(env, { method: "OPTIONS" });
  check("OPTIONS from upset.live -> 204 with CORS", r.status === 204 && r.headers.get("Access-Control-Allow-Origin") === "https://upset.live");
  r = await call(env, { method: "OPTIONS", origin: "http://localhost:5173" });
  check("OPTIONS from localhost dev -> 204", r.status === 204 && r.headers.get("Access-Control-Allow-Origin") === "http://localhost:5173");
  r = await call(env, { method: "OPTIONS", origin: "https://evil.example" });
  check("OPTIONS from another site -> 403, no CORS header", r.status === 403 && !r.headers.get("Access-Control-Allow-Origin"));
  r = await call(env, { origin: "https://evil.example", body: basket(["night-print"]) });
  check("POST from another site -> 403 and no hold", r.status === 403 && item("i-print").inventory === 3 && stripeCalls.length === 0);
  r = await call(env, { origin: null, body: basket(["night-print"]) });
  check("POST with no Origin -> 403", r.status === 403);
  r = await call(env, { method: "GET" });
  check("GET /checkout -> 405", r.status === 405);
  r = await call(env, { path: "/other" });
  check("unknown path -> 404", r.status === 404);
}

// Basket validation
resetWorld();
{
  const env = makeEnv();
  const bad = [
    ["bad JSON", { rawBody: "{not json" }],
    ["no items", { body: {} }],
    ["empty basket", { body: { items: [] } }],
    ["items not a list", { body: { items: "night-print" } }],
    ["non-string slug", { body: { items: [{ slug: 42, quantity: 1 }] } }],
    ["over-long slug", { body: basket(["x".repeat(201)]) }],
    ["quantity 0", { body: basket(["night-print", 0]) }],
    ["negative quantity", { body: basket(["night-print", -2]) }],
    ["fractional quantity", { body: basket(["night-print", 1.5]) }],
    ["quantity as text", { body: { items: [{ slug: "night-print", quantity: "2" }] } }],
    ["quantity 11 (over the per-line limit of 10)", { body: basket(["cents", 11]) }],
    ["11 different lines (over the limit of 10)", { body: basket(...Array.from({ length: 11 }, (_, n) => [`slug-${n}`])) }],
    ["the same slug twice adding up to 11", { body: basket(["cents", 6], ["cents", 5]) }],
  ];
  for (const [label, request] of bad) {
    const r = await call(env, request);
    check(`${label} -> 400`, r.status === 400 && r.json?.error === "bad_request", `got ${r.status}`);
  }
  check("validation failures never touch Directus or Stripe", directusLog.length === 0 && stripeCalls.length === 0);
}

// Items that must not be sold
resetWorld();
{
  const env = makeEnv();
  for (const [slug, expected, label] of [
    ["missing-slug", 404, "unknown slug"],
    ["no-price", 404, "empty price"],
    ["archived", 404, "archived item"],
    ["closed", 404, "closed_collective item"],
    ["zero-stock", 409, "stock 0"],
    ["null-stock", 409, "empty stock"],
  ]) {
    const r = await call(env, { body: basket([slug]) });
    check(`${label} -> ${expected}`, r.status === expected, `got ${r.status}`);
  }
  const r = await call(env, { body: basket(["night-print"], ["no-price"], ["closed"]) });
  check("basket with unavailable lines -> 404 naming exactly those slugs, nothing held", r.status === 404 && r.json?.unavailable?.join() === "no-price,closed" && item("i-print").inventory === 3);
  check("refusals never call Stripe", stripeCalls.length === 0);
  check("refusals never change stock", item("i-zero").inventory === 0 && item("i-null").inventory === null && item("i-archived").inventory === 2 && item("i-closed").inventory === 2 && item("i-noprice").inventory === 4);
}

// Happy path: a one-line basket (a shop print)
resetWorld();
{
  const env = makeEnv();
  const before = Math.floor(Date.now() / 1000);
  const r = await call(env, { body: basket(["night-print", 2]) });
  check("one-line basket -> 200 with a Stripe URL", r.status === 200 && r.json?.url?.startsWith("https://checkout.stripe.com/"));
  check("answer carries CORS for upset.live", r.headers.get("Access-Control-Allow-Origin") === "https://upset.live");
  check("two units held (3 -> 1)", item("i-print").inventory === 1);
  const p = stripeCalls[0];
  check("Stripe: payment mode; payment methods left to the Dashboard (newer accounts refuse payment_method_types)", p.get("mode") === "payment" && !p.has("payment_method_types[]"));
  check("Stripe: £45.00 -> 4500 pence in gbp, quantity 2", p.get("line_items[0][price_data][unit_amount]") === "4500" && p.get("line_items[0][price_data][currency]") === "gbp" && p.get("line_items[0][quantity]") === "2");
  check("Stripe: the Directus title, and the item id on the line", p.get("line_items[0][price_data][product_data][name]") === "Night Print" && p.get("line_items[0][price_data][product_data][metadata][vault_item_id]") === "i-print");
  check("Stripe: holds stored on the session and the payment", p.get("metadata[holds]") === "i-print:2" && p.get("payment_intent_data[metadata][holds]") === "i-print:2");
  const expires = Number(p.get("expires_at"));
  check("Stripe: expires 31 minutes out (>= Stripe's 30-minute minimum)", expires - before >= 31 * 60 - 1 && expires - before <= 31 * 60 + 2, `delta ${expires - before}`);
  check("Stripe: success URL returns to upset.live with the session id placeholder", p.get("success_url") === "https://upset.live/order/complete?session_id={CHECKOUT_SESSION_ID}");
  check("Stripe: cancel URL returns to the basket", p.get("cancel_url") === "https://upset.live/basket");
  check("Stripe: asks for a GB delivery address", p.get("shipping_address_collection[allowed_countries][0]") === "GB" && !p.has("shipping_address_collection[allowed_countries][1]"));
  check("Stripe: no shipping rate unless configured", !p.has("shipping_options[0][shipping_rate]"));
  check("Stripe: the item photo is passed as its public Directus asset", p.get("line_items[0][price_data][product_data][images][0]") === "https://cms.test/assets/0b5e9d2a-6c1f-4f6e-9a6b-2f1d3c4b5a69");
}

// A mixed basket: print x2, the one-off with an awkward slug, a digital release x3
resetWorld();
{
  const env = makeEnv({ SHIPPING_RATE_ID: "shr_test_1", SHIPPING_COUNTRIES: "GB, ie" });
  const r = await call(env, { origin: "http://localhost:5173", body: basket(["night-print", 2], ["Fruits and Goddess ", 1], ["digital-ep", 3]) });
  check("mixed basket -> 200", r.status === 200);
  check("every line held (print 3 -> 1, one-off 1 -> 0, EP 100 -> 97)", item("i-print").inventory === 1 && item("i-oneoff").inventory === 0 && item("i-digital").inventory === 97);
  const p = stripeCalls[0];
  check("three Stripe lines in basket order with Directus prices", p.get("line_items[0][price_data][unit_amount]") === "4500" && p.get("line_items[1][price_data][unit_amount]") === "15000" && p.get("line_items[2][price_data][unit_amount]") === "700" && p.get("line_items[2][quantity]") === "3");
  check("holds string lists all three lines", p.get("metadata[holds]") === "i-print:2,i-oneoff:1,i-digital:3");
  check("a physical item in the basket -> delivery address GB + IE and the shipping rate", p.get("shipping_address_collection[allowed_countries][1]") === "IE" && p.get("shipping_options[0][shipping_rate]") === "shr_test_1");
  check("success and cancel return to localhost in development", p.get("success_url").startsWith("http://localhost:5173/order/complete") && p.get("cancel_url") === "http://localhost:5173/basket");
  const again = await call(env, { body: basket(["Fruits and Goddess "]) });
  check("second buyer of the one-off -> 409 sold_out, 0 available", again.status === 409 && again.json?.error === "sold_out" && again.json?.available?.["Fruits and Goddess "] === 0 && stripeCalls.length === 1);
  const trimmed = await call(env, { body: basket(["Fruits and Goddess"]) });
  check("slug is matched exactly (trimmed slug is not the item)", trimmed.status === 404);
}

// Pence rounding, digital-only basket, duplicate lines merged
resetWorld();
{
  const env = makeEnv();
  await call(env, { body: basket(["cents"]) });
  check("£12.34 -> 1234 (no float drift)", stripeCalls[0].get("line_items[0][price_data][unit_amount]") === "1234");
  check("a malformed photo id is never put in the Stripe image address", !stripeCalls[0].has("line_items[0][price_data][product_data][images][0]"));
  await call(env, { body: basket(["digital-ep", 2]) });
  check("digital-only basket: no delivery address, no shipping rate", ![...stripeCalls[1].keys()].some((key) => key.startsWith("shipping")));
  check("an item without a photo sends no image", ![...stripeCalls[1].keys()].some((key) => key.includes("[images]")));
  const r = await call(env, { body: basket(["cents", 1], ["cents", 2]) });
  check("the same slug twice is merged into one line of 3", r.status === 200 && stripeCalls[2].get("line_items[0][quantity]") === "3" && !stripeCalls[2].has("line_items[1][quantity]") && item("i-cents").inventory === 1);
}

// Not enough stock for a line: report what's left, hold nothing
resetWorld();
{
  const env = makeEnv();
  const r = await call(env, { body: basket(["night-print", 2], ["cents", 6 - 1], ["Fruits and Goddess ", 2]) });
  check("one line asks for more than exists -> 409 with what's left of that line", r.status === 409 && r.json?.available?.["Fruits and Goddess "] === 1 && Object.keys(r.json.available).length === 1);
  check("nothing held, Stripe not called", item("i-print").inventory === 3 && item("i-cents").inventory === 5 && item("i-oneoff").inventory === 1 && stripeCalls.length === 0);
}

// Race inside a basket: the last line loses its stock between the check and the hold
resetWorld();
{
  const env = makeEnv();
  beforePatch = (target) => {
    if (target.id === "i-oneoff" && target.inventory === 1) target.inventory = 0; // another buyer took it
  };
  const r = await call(env, { body: basket(["night-print", 2], ["cents", 1], ["Fruits and Goddess ", 1]) });
  check("lost race on the last line -> 409 for that line, Stripe never called", r.status === 409 && r.json?.available?.["Fruits and Goddess "] === 0 && stripeCalls.length === 0);
  check("the lines already held are given back (all or nothing)", item("i-print").inventory === 3 && item("i-cents").inventory === 5 && item("i-oneoff").inventory === 0);
}

// Race: stock keeps changing under us -> give up after 3 tries, change nothing
resetWorld();
{
  const env = makeEnv();
  beforePatch = (target) => {
    if (target.id === "i-print") target.inventory += 10;
  };
  const r = await call(env, { body: basket(["night-print"]) });
  check("never-settling stock -> 409 after the retries", r.status === 409 && stripeCalls.length === 0);
  check("exactly 3 update attempts", directusLog.filter((line) => line.startsWith("PATCH")).length === 3);
  check("our own -1 was never applied", item("i-print").inventory === 33);
}

// Real interleaving: two buyers check out the last unit at the same moment
resetWorld();
{
  const env = makeEnv();
  const [a, b] = await Promise.all([
    call(env, { ip: "2.2.2.2", body: basket(["Fruits and Goddess "], ["cents"]) }),
    call(env, { ip: "3.3.3.3", body: basket(["cents"], ["Fruits and Goddess "]) }),
  ]);
  const statuses = [a.status, b.status].sort().join(",");
  check("simultaneous baskets with the same one-off: exactly one 200 and one 409", statuses === "200,409", statuses);
  check("one Stripe session; one-off 0; the loser's cents given back (5 -> 4)", stripeCalls.length === 1 && item("i-oneoff").inventory === 0 && item("i-cents").inventory === 4);
}

// Five buyers, three prints, two each
resetWorld();
{
  const env = makeEnv();
  items.find((entry) => entry.id === "i-print").inventory = 6;
  const results = await Promise.all([1, 2, 3, 4, 5].map((n) => call(env, { ip: `9.9.9.${n}`, body: basket(["night-print", 2]) })));
  const ok = results.filter((result) => result.status === 200).length;
  check("5 simultaneous buyers of 2 each, 6 in stock: 3 succeed, stock 0, never negative", ok === 3 && item("i-print").inventory === 0 && stripeCalls.length === 3, `ok=${ok} inv=${item("i-print").inventory}`);
}

// Stripe failure gives every line back
resetWorld();
{
  const env = makeEnv();
  stripeMode = "fail";
  const r = await call(env, { body: basket(["night-print", 2], ["cents", 3]) });
  check("Stripe failure -> 502 payment_unavailable", r.status === 502 && r.json?.error === "payment_unavailable");
  check("Stripe failure -> every hold released (3 and 5 again)", item("i-print").inventory === 3 && item("i-cents").inventory === 5);
  check("Stripe failure is not counted against the visitor", !env.EVENTS.store.has("holds:1.1.1.1"));
}

// Stripe failure AND the release fails -> stock stays low (safe side), 502
resetWorld();
{
  const env = makeEnv();
  stripeMode = "fail";
  onStripe = () => {
    directusDown = "patch"; // Directus stops accepting updates while Stripe is failing
  };
  const r = await call(env, { body: basket(["night-print"]) });
  check("failed release -> still 502, stock 2 (too low, never too high)", r.status === 502 && item("i-print").inventory === 2);
}

// Directus fails in the middle of holding a basket -> the earlier lines are given back
resetWorld();
{
  const env = makeEnv();
  let patches = 0;
  beforePatch = () => {
    patches += 1;
    if (patches === 2) throw new Error("network down"); // the second line's update fails
  };
  const r = await call(env, { body: basket(["night-print", 1], ["cents", 1]) });
  check("Directus error on the second line -> 500", r.status === 500 && r.json?.error === "server_error");
  check("no Stripe call; the first line is given back (print 3, cents 5)", stripeCalls.length === 0 && item("i-print").inventory === 3 && item("i-cents").inventory === 5);
}

// Per-visitor hold limit
resetWorld();
{
  const env = makeEnv({ MAX_HOLDS_PER_IP: "2" });
  const first = await call(env, { ip: "7.7.7.7", body: basket(["cents"]) });
  const second = await call(env, { ip: "7.7.7.7", body: basket(["cents"]) });
  const third = await call(env, { ip: "7.7.7.7", body: basket(["cents"]) });
  check("checkouts 1 and 2 from one visitor -> 200", first.status === 200 && second.status === 200);
  check("checkout 3 from the same visitor -> 429 and no hold taken", third.status === 429 && item("i-cents").inventory === 3);
  const other = await call(env, { ip: "8.8.8.8", body: basket(["cents"]) });
  check("another visitor is unaffected", other.status === 200);
  check("the count expires with the holds", env.EVENTS.store.get("holds:7.7.7.7").ttl === 31 * 60);
}

// Misconfiguration and Directus outage
resetWorld();
{
  let r = await call(makeEnv({ DIRECTUS_TOKEN: "" }), { body: basket(["night-print"]) });
  check("missing Directus token -> 500 with CORS (browser can read the error)", r.status === 500 && r.headers.get("Access-Control-Allow-Origin") === "https://upset.live");
  r = await call(makeEnv({ DIRECTUS_TOKEN: "wrong" }), { body: basket(["night-print"]) });
  check("wrong Directus token -> 500, nothing changed", r.status === 500 && item("i-print").inventory === 3);
  directusDown = "all";
  r = await call(makeEnv(), { body: basket(["night-print"]) });
  check("Directus down -> 500", r.status === 500 && r.json?.error === "server_error");
  directusDown = null;
  r = await call(makeEnv({ STRIPE_SECRET_KEY: "" }), { body: basket(["night-print"], ["cents", 2]) });
  check("missing Stripe key -> 502 and every hold is released", r.status === 502 && item("i-print").inventory === 3 && item("i-cents").inventory === 5);
}

// Webhooks
resetWorld();
{
  const env = makeEnv();
  item("i-oneoff").inventory = 0; // a held one-off
  item("i-print").inventory = 1; // two prints held

  let payload = expiredEvent("evt_1", "i-oneoff:1,i-print:2");
  let r = await webhook(env, payload, null);
  check("webhook without signature -> 400, no change", r.status === 400 && item("i-oneoff").inventory === 0);
  r = await webhook(env, payload, signed(payload, { secret: "whsec_wrong" }));
  check("webhook with the wrong secret -> 400", r.status === 400 && item("i-oneoff").inventory === 0);
  r = await webhook(env, payload, signed(payload, { timestamp: Math.floor(Date.now() / 1000) - 3600 }));
  check("webhook signed an hour ago -> 400 (replay refused)", r.status === 400);
  r = await webhook(env, payload.replace("i-print:2", "i-print:9"), signed(payload));
  check("webhook with an edited body -> 400", r.status === 400 && item("i-print").inventory === 1);
  r = await webhook(env, payload, `${signed(payload)},v0=ignored`);
  check("valid expired event -> 200 and every line is back (one-off 0 -> 1, prints 1 -> 3)", r.status === 200 && item("i-oneoff").inventory === 1 && item("i-print").inventory === 3);
  r = await webhook(env, payload, signed(payload));
  check("same event delivered again -> 200 duplicate, nothing added twice", r.status === 200 && r.json?.duplicate === true && item("i-oneoff").inventory === 1 && item("i-print").inventory === 3);

  payload = expiredEvent("evt_2", "i-oneoff:1", "checkout.session.completed");
  r = await webhook(env, payload, signed(payload));
  check("paid checkout event -> 200, stock untouched", r.status === 200 && item("i-oneoff").inventory === 1);

  payload = expiredEvent("evt_3", null);
  r = await webhook(env, payload, signed(payload));
  check("expired checkout without our holds -> 200, ignored", r.status === 200 && item("i-oneoff").inventory === 1);

  payload = expiredEvent("evt_3b", "garbage,:5,i-print:x,i-print:-1");
  r = await webhook(env, payload, signed(payload));
  check("malformed holds are ignored, never applied", r.status === 200 && item("i-print").inventory === 3);

  payload = expiredEvent("evt_4", "i-closed:1,i-cents:1");
  r = await webhook(env, payload, signed(payload));
  check("a line whose item closed since is skipped; the others come back", r.status === 200 && item("i-closed").inventory === 2 && item("i-cents").inventory === 6 && env.EVENTS.store.has("event:evt_4"));

  item("i-null").inventory = null;
  payload = expiredEvent("evt_5", "i-null:2");
  r = await webhook(env, payload, signed(payload));
  check("release onto an empty stock field -> 2", r.status === 200 && item("i-null").inventory === 2);

  // Partial failure: the first line comes back, the second fails; Stripe's retry must not add the first again.
  item("i-print").inventory = 1;
  item("i-cents").inventory = 4;
  let patches = 0;
  beforePatch = () => {
    patches += 1;
    if (patches === 2) throw new Error("network down");
  };
  payload = expiredEvent("evt_6", "i-print:2,i-cents:1");
  r = await webhook(env, payload, signed(payload));
  check("second line fails -> 500 so Stripe retries; first line back once (1 -> 3); event not recorded", r.status === 500 && item("i-print").inventory === 3 && item("i-cents").inventory === 4 && !env.EVENTS.store.has("event:evt_6"));
  beforePatch = null;
  r = await webhook(env, payload, signed(payload));
  check("Stripe's retry: only the missing line comes back (cents 4 -> 5), prints stay 3", r.status === 200 && item("i-print").inventory === 3 && item("i-cents").inventory === 5 && env.EVENTS.store.has("event:evt_6"));
  check("handled events and lines are kept for 7 days", env.EVENTS.store.get("event:evt_6").ttl === 7 * 24 * 60 * 60 && env.EVENTS.store.get("released:evt_6:i-print").ttl === 7 * 24 * 60 * 60);

  r = await call(env, { method: "GET", path: "/stripe-webhook", origin: null });
  check("GET /stripe-webhook -> 405", r.status === 405);
}

// POST /release: cancel an unfinished checkout
resetWorld();
{
  const env = makeEnv();
  const started = await call(env, { body: basket(["Fruits and Goddess "]) });
  check("checkout answers the session id and when it expires", started.status === 200 && started.json?.session === "cs_test_1abc" && Number.isInteger(started.json?.expires_at));
  let r = await call(env, { path: "/release", method: "OPTIONS" });
  check("OPTIONS /release from upset.live -> 204", r.status === 204);
  r = await call(env, { path: "/release", origin: "https://evil.example", body: { session: started.json.session } });
  check("/release from another site -> 403, Stripe not asked", r.status === 403 && expireCalls.length === 0);
  for (const bad of [{}, { session: 42 }, { session: "pi_123" }, { session: "cs_test_../../v1/refunds" }, { session: `cs_test_${"a".repeat(251)}` }]) {
    r = await call(env, { path: "/release", body: bad });
    check(`/release with ${JSON.stringify(bad).slice(0, 40)} -> 400`, r.status === 400);
  }
  check("bad ids never reach Stripe", expireCalls.length === 0);
  r = await call(env, { path: "/release", body: { session: started.json.session } });
  check("/release of an open checkout -> released: true, Stripe expired it", r.status === 200 && r.json?.released === true && sessions.get("cs_test_1abc").status === "expired");
  check("/release does not touch stock itself (the webhook does)", item("i-oneoff").inventory === 0);
  r = await call(env, { path: "/release", body: { session: started.json.session } });
  check("/release again (already expired) -> released: false", r.status === 200 && r.json?.released === false);
  sessions.set("cs_test_paid1", { status: "complete" });
  r = await call(env, { path: "/release", body: { session: "cs_test_paid1" } });
  check("/release of a paid checkout -> released: false, the sale stands", r.status === 200 && r.json?.released === false && sessions.get("cs_test_paid1").status === "complete");
  stripeMode = "down";
  r = await call(env, { path: "/release", body: { session: "cs_test_other" } });
  check("/release while Stripe errors -> 500", r.status === 500);
  stripeMode = "ok";
  // Stripe now sends the expired webhook for the released checkout; it puts the one-off back exactly once.
  const payload = expiredEvent("evt_rel", stripeCalls[0].get("metadata[holds]"));
  await webhook(env, payload, signed(payload));
  await webhook(env, payload, signed(payload));
  check("the webhook after a release puts the stock back exactly once", item("i-oneoff").inventory === 1);
}

// End to end: hold a basket, then the checkout expires
resetWorld();
{
  const env = makeEnv();
  const r = await call(env, { body: basket(["Fruits and Goddess "], ["night-print", 3]) });
  check("e2e: hold the one-off and all three prints", r.status === 200 && item("i-oneoff").inventory === 0 && item("i-print").inventory === 0);
  const payload = expiredEvent("evt_e2e", stripeCalls[0].get("metadata[holds]"));
  await webhook(env, payload, signed(payload));
  check("e2e: buyer gave up, Stripe expired it -> everything back on sale", item("i-oneoff").inventory === 1 && item("i-print").inventory === 3);
  const again = await call(env, { ip: "4.4.4.4", body: basket(["Fruits and Goddess "]) });
  check("e2e: the next buyer can now check out", again.status === 200 && item("i-oneoff").inventory === 0);
}


// ------------------------------------------------------------- Marketplace stage 3

async function connectWebhook(env, event, { secret = CONNECT_SECRET } = {}) {
  const payload = JSON.stringify(event);
  return call(env, { path: "/stripe-connect-webhook", origin: null, ip: null, rawBody: payload, headers: { "Stripe-Signature": signed(payload, { secret }) } });
}
const fromConnect = (id, type, account, object) => ({ id, type, account, data: { object } });

// A basket from three shops: house, Gor, Mofe -> three pages, in basket order
resetWorld();
{
  const env = makeEnv();
  const r = await call(env, { body: basket(["night-print", 1], ["gor-print", 2], ["gor-zine", 3], ["mofe-tee", 1]) });
  check("3 shops -> 200 with 3 payments in basket order", r.status === 200 && r.json?.payments?.length === 3 && r.json.payments.map((payment) => payment.shop).join() === "upsetxociety,gor-goods,mofe");
  check("first payment repeated as url/session for older sites", r.json.url === r.json.payments[0].url && r.json.session === r.json.payments[0].session);
  check("every line held at once", item("i-print").inventory === 2 && item("i-gor").inventory === 3 && item("i-gor-zine").inventory === 2 && item("i-mofe").inventory === 3);
  check("house page on the collective's account; artists' pages on their own accounts", sessionAccounts.join() === ",acct_gor1,acct_mofe1");
  check("payments name the account for the site (null for the house)", r.json.payments[0].account === null && r.json.payments[1].account === "acct_gor1");
  const [house, gor, mofe] = stripeCalls;
  check("house page: no application fee", !house.has("payment_intent_data[application_fee_amount]"));
  // Gor: 2 x 3000 + 3 x 833 = 8499 pence; 6% = 509.94 -> 509 (rounded down)
  check("Gor page: 6% of £84.99 = 509 pence, rounded down", gor.get("payment_intent_data[application_fee_amount]") === "509", gor.get("payment_intent_data[application_fee_amount]"));
  check("Mofe page: 6% of £25.00 = 150 pence", mofe.get("payment_intent_data[application_fee_amount]") === "150");
  check("each page holds only its own lines", house.get("metadata[holds]") === "i-print:1" && gor.get("metadata[holds]") === "i-gor:2,i-gor-zine:3" && mofe.get("metadata[holds]") === "i-mofe:1");
  check("pages share one basket id and say 1/3, 2/3, 3/3", new Set(stripeCalls.map((p) => p.get("metadata[basket]"))).size === 1 && stripeCalls.map((p) => p.get("metadata[payment]")).join() === "1/3,2/3,3/3");
  check("several pages -> buyers come back to /order/next", gor.get("success_url") === "https://upset.live/order/next?session_id={CHECKOUT_SESSION_ID}");
  check("one visitor hold counted for the whole basket", env.EVENTS.store.get("holds:1.1.1.1").value === "1");
}

// The shipping rate (a collective object) is only put on house pages
resetWorld();
{
  const env = makeEnv({ SHIPPING_RATE_ID: "shr_test_1" });
  await call(env, { body: basket(["night-print"], ["gor-print"]) });
  check("shipping rate on the house page only; both ask for an address", stripeCalls[0].get("shipping_options[0][shipping_rate]") === "shr_test_1" && !stripeCalls[1].has("shipping_options[0][shipping_rate]") && stripeCalls[1].get("shipping_address_collection[allowed_countries][0]") === "GB");
}

// A single artist shop -> one page, /order/complete
resetWorld();
{
  const env = makeEnv();
  const r = await call(env, { body: basket(["gor-print"]) });
  check("artist-only basket -> one payment on the artist's account, /order/complete", r.status === 200 && r.json.payments.length === 1 && sessionAccounts[0] === "acct_gor1" && stripeCalls[0].get("success_url").includes("/order/complete"));
  check("a shop record with no artist counts as the house (no fee, collective account)", (await call(env, { ip: "5.5.5.5", body: basket(["house-labelled"]) })).status === 200 && sessionAccounts[1] === null && !stripeCalls[1].has("payment_intent_data[application_fee_amount]"));
}

// Shops that can't sell
resetWorld();
{
  const env = makeEnv();
  let r = await call(env, { body: basket(["night-print"], ["draft-thing"]) });
  check("product of a draft shop -> not_available, nothing held", r.status === 404 && r.json?.unavailable?.join() === "draft-thing" && item("i-print").inventory === 3);
  r = await call(env, { body: basket(["not-ready"]) });
  check("product of a shop not Ready to sell -> not_available (hidden from the Worker)", r.status === 404);
  shops.find((shop) => shop.id === "s-gor").stripe_account_id = "acct_bad-id!";
  r = await call(env, { body: basket(["gor-print"]) });
  check("malformed Stripe account id -> not_available", r.status === 404 && item("i-gor").inventory === 5);
  shops.find((shop) => shop.id === "s-gor").stripe_account_id = "acct_gor1";
  r = await call(env, { body: basket(["night-print"], ["a1"], ["a2"], ["a3"], ["a4"], ["a5"]) });
  check("6 shops in one basket -> 400 too_many_shops, nothing held", r.status === 400 && r.json?.error === "too_many_shops" && r.json?.max === 5 && item("i-a1").inventory === 9 && stripeCalls.length === 0);
  r = await call(env, { body: basket(["a1"], ["a2"], ["a3"], ["a4"], ["a5"]) });
  check("5 shops -> 200 with 5 pages", r.status === 200 && r.json.payments.length === 5);
  check("a £1.00 page: 6 pence fee", stripeCalls[0].get("payment_intent_data[application_fee_amount]") === "6");
}

// Fee edge cases and a bad setting
resetWorld();
{
  let r = await call(makeEnv({ PLATFORM_FEE_PERCENT: "0" }), { body: basket(["gor-print"]) });
  check("fee 0% -> no application fee sent", r.status === 200 && !stripeCalls[0].has("payment_intent_data[application_fee_amount]"));
  r = await call(makeEnv({ PLATFORM_FEE_PERCENT: "seventy" }), { ip: "6.6.6.6", body: basket(["gor-print"]) });
  check("a broken fee setting -> 502 and the hold given back", r.status === 502 && item("i-gor").inventory === 4);
}

// A page fails halfway: earlier pages cancelled, later lines given back now
resetWorld();
{
  const env = makeEnv();
  let made = 0;
  onStripe = () => {
    made += 1;
    if (made === 2) stripeMode = "fail";
  };
  const r = await call(env, { body: basket(["night-print", 1], ["gor-print", 1], ["mofe-tee", 1]) });
  check("second page fails -> 502", r.status === 502 && r.json?.error === "payment_unavailable");
  check("the first page was cancelled at Stripe (its webhook returns its stock)", expireCalls.join() === "cs_test_1abc" && sessions.get("cs_test_1abc").status === "expired");
  check("lines without a page are given back now (Gor 5, Mofe 4); the house line waits for its webhook", item("i-gor").inventory === 5 && item("i-mofe").inventory === 4 && item("i-print").inventory === 2);
  stripeMode = "ok";
  onStripe = null;
}

// /release on an artist's page
resetWorld();
{
  const env = makeEnv();
  const r = await call(env, { body: basket(["night-print"], ["gor-print"]) });
  const gor = r.json.payments[1];
  let released = await call(env, { path: "/release", body: { session: gor.session } });
  check("/release of an artist page without its account -> Stripe can't find it, released: false", released.json?.released === false);
  released = await call(env, { path: "/release", body: { session: gor.session, account: "acct_gor1" } });
  check("/release with the artist's account -> released: true", released.json?.released === true && sessions.get(gor.session).status === "expired");
  released = await call(env, { path: "/release", body: { session: gor.session, account: "acct_../x" } });
  check("/release with a malformed account -> 400", released.status === 400);
}

// The Connect webhook
resetWorld();
{
  const env = makeEnv();
  let r = await webhook(env, JSON.stringify(fromConnect("evt_c0", "account.updated", "acct_gor1", {})), signed(JSON.stringify(fromConnect("evt_c0", "account.updated", "acct_gor1", {}))));
  check("Connect events on the platform webhook are ignored there", r.status === 200 && accountLinks.length === 0);
  r = await connectWebhook(env, fromConnect("evt_c1", "checkout.session.expired", "acct_gor1", { metadata: { holds: "i-gor:2" } }), { secret: WEBHOOK_SECRET });
  check("Connect webhook signed with the platform secret -> 400", r.status === 400 && item("i-gor").inventory === 5);
  item("i-gor").inventory = 3;
  r = await connectWebhook(env, fromConnect("evt_c1", "checkout.session.expired", "acct_gor1", { metadata: { holds: "i-gor:2" } }));
  check("an artist page expired -> its stock comes back (3 -> 5)", r.status === 200 && item("i-gor").inventory === 5);
  r = await connectWebhook(env, fromConnect("evt_c1", "checkout.session.expired", "acct_gor1", { metadata: { holds: "i-gor:2" } }));
  check("the same event again -> duplicate, nothing added twice", r.json?.duplicate === true && item("i-gor").inventory === 5);
  r = await connectWebhook(env, { id: "evt_c2", type: "checkout.session.expired", data: { object: { metadata: { holds: "i-gor:1" } } } });
  check("an event without an account is ignored", r.status === 200 && r.json?.ignored === true && item("i-gor").inventory === 5);

  // account.updated -> Ready to sell follows Stripe's current state
  accounts.set("acct_mofe1", { charges_enabled: false, details_submitted: true });
  r = await connectWebhook(env, fromConnect("evt_c3", "account.updated", "acct_mofe1", { charges_enabled: true }));
  check("account.updated reads the account fresh: payments off -> Ready to sell unticked", r.status === 200 && shops.find((shop) => shop.id === "s-mofe").ready_to_sell === false);
  const mofeTee = await call(env, { body: basket(["mofe-tee"]) });
  check("...and its products can't be bought", mofeTee.status === 404);
  accounts.set("acct_mofe1", { charges_enabled: true, details_submitted: true });
  r = await connectWebhook(env, fromConnect("evt_c4", "account.updated", "acct_mofe1", {}));
  check("payments back on -> Ready to sell ticked again", shops.find((shop) => shop.id === "s-mofe").ready_to_sell === true);
  r = await connectWebhook(env, fromConnect("evt_c5", "account.updated", "acct_unknown1", {}));
  check("account.updated for an account no shop uses -> ignored", r.status === 200);

  // charge.refunded -> give back the matching share of the 6%
  fees.set("fee_1", { amount: 180, amount_refunded: 0 });
  r = await connectWebhook(env, fromConnect("evt_r1", "charge.refunded", "acct_gor1", { amount: 3000, amount_refunded: 1000, application_fee: "fee_1" }));
  check("a £10 partial refund of a £30 sale -> 60 pence of the 180 fee given back", r.status === 200 && feeRefunds.length === 1 && feeRefunds[0].amount === 60 && feeRefunds[0].key === "fee-refund-evt_r1");
  r = await connectWebhook(env, fromConnect("evt_r1", "charge.refunded", "acct_gor1", { amount: 3000, amount_refunded: 1000, application_fee: "fee_1" }));
  check("the same refund event again -> nothing more", feeRefunds.length === 1);
  r = await connectWebhook(env, fromConnect("evt_r2", "charge.refunded", "acct_gor1", { amount: 3000, amount_refunded: 3000, application_fee: "fee_1" }));
  check("then refunded in full -> the remaining 120 pence given back (fee fully refunded)", feeRefunds.length === 2 && feeRefunds[1].amount === 120 && fees.get("fee_1").amount_refunded === 180);
  r = await connectWebhook(env, fromConnect("evt_r3", "charge.refunded", "acct_gor1", { amount: 3000, amount_refunded: 3000, application_fee: "fee_1" }));
  check("a later event for an already-returned fee -> nothing more", r.status === 200 && feeRefunds.length === 2);
  fees.set("fee_2", { amount: 150, amount_refunded: 150 });
  r = await connectWebhook(env, fromConnect("evt_r4", "charge.refunded", "acct_mofe1", { amount: 2500, amount_refunded: 2500, application_fee: "fee_2" }));
  check("fee already returned some other way -> nothing more", feeRefunds.length === 2);
  r = await connectWebhook(env, fromConnect("evt_r5", "charge.refunded", "acct_gor1", { amount: 3000, amount_refunded: 3000, application_fee: null }));
  check("a refund with no fee (house-style charge) -> nothing", r.status === 200 && feeRefunds.length === 2);
  fees.set("fee_3", { amount: 7, amount_refunded: 0 });
  r = await connectWebhook(env, fromConnect("evt_r6", "charge.refunded", "acct_gor1", { amount: 100, amount_refunded: 33, application_fee: "fee_3" }));
  check("rounding: 33p of £1 with a 7p fee -> 2p back", feeRefunds.length === 3 && feeRefunds[2].amount === 2);
  r = await connectWebhook(env, fromConnect("evt_x", "payout.paid", "acct_gor1", {}));
  check("other Connect events are acknowledged and ignored", r.status === 200 && r.json?.received === true);
}

// Connect Stripe: the artist's link
resetWorld();
{
  const env = makeEnv();
  const NEW = "11111111-1111-4111-8111-111111111111";
  const TOKEN_NEW = "22222222-2222-4222-8222-222222222222";
  const link = (shop, token, path = "/connect") => call(env, { method: "GET", path: `${path}?shop=${shop}&token=${token}`, origin: null, ip: "8.8.4.4" });
  let r = await link(NEW, "22222222-2222-4222-8222-999999999999");
  check("wrong token -> 404 page, no Stripe account created", r.status === 404 && accountCreates.length === 0 && /This link doesn/.test(r.text));
  r = await link(NEW, "not-a-uuid");
  check("malformed token -> 404", r.status === 404);
  r = await link("55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666");
  check("the house shop can't be connected -> 404", r.status === 404 && accountCreates.length === 0);
  r = await link(NEW, TOKEN_NEW);
  const newShop = shops.find((shop) => shop.id === NEW);
  const made = accountCreates[0]?.params;
  check("first visit: one v2 account (Stripe collects fees and losses, full dashboard, GB, card payments)", accountCreates.length === 1 && made.defaults.responsibilities.fees_collector === "stripe" && made.defaults.responsibilities.losses_collector === "stripe" && made.dashboard === "full" && made.identity.country === "gb" && made.configuration.merchant.capabilities.card_payments.requested === true && made.metadata.shop_id === NEW && accountCreates[0].key === `connect-account-${NEW}`);
  check("its id stored on the shop", newShop.stripe_account_id === "acct_new1");
  check("redirected (303) to Stripe's sign-up", r.status === 303 && r.headers.get("Location").startsWith("https://connect.stripe.com/"));
  check("sign-up returns to /connect/done and refreshes to /connect, same shop and token", accountLinks[0].get("return_url") === `${WORKER_ORIGIN}/connect/done?shop=${NEW}&token=${TOKEN_NEW}` && accountLinks[0].get("refresh_url") === `${WORKER_ORIGIN}/connect?shop=${NEW}&token=${TOKEN_NEW}` && accountLinks[0].get("type") === "account_onboarding" && !accountLinks[0].get("configurations"));
  r = await link(NEW, TOKEN_NEW);
  check("second visit continues the SAME account (no new account)", accountCreates.length === 1 && accountLinks[1].get("account") === "acct_new1");
  r = await link(NEW, TOKEN_NEW, "/connect/done");
  check("back from Stripe, not finished -> 'Almost there' with a continue link; still not ready", r.status === 200 && /Almost there/.test(r.text) && newShop.ready_to_sell === false);
  accounts.set("acct_new1", { charges_enabled: true, details_submitted: true });
  r = await link(NEW, TOKEN_NEW, "/connect/done");
  check("back from Stripe, finished -> 'connected' and Ready to sell ticked", /Your shop is connected/.test(r.text) && newShop.ready_to_sell === true);
  const linksBefore = accountLinks.length;
  r = await link(NEW, TOKEN_NEW);
  check("a ready shop's link no longer opens sign-up (a leaked link is useless)", r.status === 200 && /Your shop is connected/.test(r.text) && accountLinks.length === linksBefore);

  // Two clicks at once on a fresh shop: one account, stored once
  shops.push({ id: "77777777-7777-4777-8777-777777777777", slug: "race", name: "Race", status: "draft", artist_id: "artist-r", ready_to_sell: false, stripe_account_id: null, connect_token: "88888888-8888-4888-8888-888888888888" });
  const [one, two] = await Promise.all([
    link("77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888"),
    link("77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888"),
  ]);
  const raceShop = shops.find((shop) => shop.slug === "race");
  check("two clicks at once -> both sent to Stripe, one account (same idempotency key)", one.status === 303 && two.status === 303 && new Set(accountCreates.filter((entry) => entry.key.endsWith("777777777777")).map((entry) => entry.id)).size === 1 && raceShop.stripe_account_id === accountCreates.at(-1).id);

  // An account can never be swapped
  shops.find((shop) => shop.id === NEW).stripe_account_id = "acct_new1";
  const patchBody = { query: { filter: { id: { _eq: NEW }, stripe_account_id: { _null: true } } }, data: { stripe_account_id: "acct_evil" } };
  await fakeShops(new URL("https://cms.test/items/shops"), { method: "PATCH", body: JSON.stringify(patchBody) });
  check("the store-only-if-empty update never replaces an existing account", shops.find((shop) => shop.id === NEW).stripe_account_id === "acct_new1");

  // Stripe down during sign-up
  shops.push({ id: "99999999-9999-4999-8999-999999999999", slug: "down", name: "Down", status: "draft", artist_id: "artist-x", ready_to_sell: false, stripe_account_id: null, connect_token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  stripeMode = "fail";
  r = await link("99999999-9999-4999-8999-999999999999", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  check("Stripe down -> 500 page, nothing stored on the shop", r.status === 500 && /went wrong/.test(r.text) && shops.at(-1).stripe_account_id === null);
  stripeMode = "ok";

  // Per-IP limit on the link
  const limited = makeEnv();
  let last;
  for (let n = 0; n < 21; n += 1) last = await call(limited, { method: "GET", path: `/connect?shop=${NEW}&token=bad`, origin: null, ip: "1.2.3.4" });
  check("21st /connect from one address in an hour -> 429", last.status === 429);
  r = await call(env, { method: "POST", path: `/connect?shop=${NEW}&token=${TOKEN_NEW}`, origin: null });
  check("POST /connect -> 405", r.status === 405);
}

// The collective's setting: keep the 6% on refunds (REFUND_PLATFORM_FEE = "false")
resetWorld();
{
  for (const setting of ["false", undefined, "no"]) {
    const env = makeEnv({ REFUND_PLATFORM_FEE: setting });
    fees.set("fee_k", { amount: 180, amount_refunded: 0 });
    const r = await connectWebhook(env, fromConnect(`evt_keep_${setting}`, "charge.refunded", "acct_gor1", { amount: 3000, amount_refunded: 3000, application_fee: "fee_k" }));
    check(`REFUND_PLATFORM_FEE=${setting}: refund acknowledged, the 6% is kept`, r.status === 200 && feeRefunds.length === 0 && fees.get("fee_k").amount_refunded === 0);
  }
}

// Products linked to a work
resetWorld();
{
  const env = makeEnv();
  const r = await call(env, { body: basket(["from-a-work"], ["own-title"]) });
  const p = stripeCalls[0];
  check("a product with no title of its own sells under its work's title and photo", r.status === 200 && p.get("line_items[0][price_data][product_data][name]") === "Siesta" && p.get("line_items[0][price_data][product_data][images][0]") === "https://cms.test/assets/1a2b3c4d-1111-4222-8333-444455556666");
  check("a product's own title and photo win over the work's", p.get("line_items[1][price_data][product_data][name]") === "Own Title" && p.get("line_items[1][price_data][product_data][images][0]") === "https://cms.test/assets/9a2b3c4d-1111-4222-8333-444455556666");
  item("i-work").work = null;
  const none = await call(env, { ip: "4.3.2.1", body: basket(["from-a-work"]) });
  check("no title anywhere (no work either) -> not_available", none.status === 404 && none.json?.unavailable?.join() === "from-a-work");
}

// End to end: a mixed basket where the buyer pays one shop and abandons the other
resetWorld();
{
  const env = makeEnv();
  const r = await call(env, { body: basket(["night-print", 2], ["gor-print", 1]) });
  check("e2e mixed: both held", r.status === 200 && item("i-print").inventory === 1 && item("i-gor").inventory === 4);
  // The house page was paid (no action). The Gor page expires on Gor's account.
  await connectWebhook(env, fromConnect("evt_mix", "checkout.session.expired", "acct_gor1", { metadata: { holds: stripeCalls[1].get("metadata[holds]") } }));
  check("e2e mixed: only the unpaid shop's stock comes back (print stays 1, Gor 4 -> 5)", item("i-print").inventory === 1 && item("i-gor").inventory === 5);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
