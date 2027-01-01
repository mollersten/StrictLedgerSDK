// End-to-end checks of checkStripe and its command, with a made-up Stripe and
// a running StrictLedger. Start a local server on the local database (never
// the real one):
//   (cd ../backend && BIND_ADDR=127.0.0.1:8080 scripts/with-local-db.sh cargo run --bin backend)
// and give it a live key for an account without limits (admin create-account
// --plan paid --hourly-actions unlimited --monthly-actions unlimited --rate-limit unlimited).
// usage: TL_BASE_URL=http://127.0.0.1:8080 TL_KEY_FILE=path/to/key node test/check-stripe.e2e.ts
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { StrictLedgerApiError, StrictLedgerClient, StripeApiError } from "../index.ts";

// These checks create data. Refuse anything but a local server.
{
  const host = new URL(process.env.TL_BASE_URL ?? "http://127.0.0.1:8080").hostname;
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host)) {
    console.error(`refusing to run against ${host}: point TL_BASE_URL at a local server`);
    process.exit(2);
  }
}

const apiKey = readFileSync(process.env.TL_KEY_FILE!, "utf8").trim();
const baseUrl = process.env.TL_BASE_URL ?? "http://127.0.0.1:8080";
const stripeKey = "rk_live_madeupkeyofthistest";
const run = Date.now().toString(36);
let n = 0;
const id = (prefix: string) => `${prefix}_${run}${++n}`;
const customer = () => id("stripe_cus");
const MINUTE = 60;
const DAY = 86_400;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// ---------------------------------------------------------------------------
// The made-up Stripe
// ---------------------------------------------------------------------------

type Event = { id: string; type: string; created: number; livemode: boolean; api_version: string; data: { object: Record<string, unknown> } };

/** An event of `ago` seconds ago, with what a real one also has. */
function event(type: string, object: Record<string, unknown>, ago = 60 * MINUTE): Event {
  const personal = { receipt_email: "jane@example.com", customer_details: { name: "Jane Doe", email: "jane@example.com", address: { city: "Umeå" } } };
  const metadata = object.metadata === undefined ? {} : { metadata: { order_note: "for Jane Doe", ...(object.metadata as object) } };
  return {
    id: id("evt"), type, livemode: true, api_version: "2026-11-18.endive",
    created: Math.floor(Date.now() / 1000) - ago,
    data: { object: { ...personal, ...object, ...metadata } },
  };
}
const fields = (cus: string, credits: unknown) => ({ strictledger_customer: cus, strictledger_credits: String(credits) });
const intent = (pi: string, cus: string, credits: unknown) => ({ id: pi, amount: 1000, amount_received: 1000, currency: "usd", status: "succeeded", metadata: fields(cus, credits) });
const refund = (pi: string, amount: number, re = id("re")) => ({ id: re, payment_intent: pi, amount, currency: "usd", status: "succeeded", metadata: {} });

class Stripe {
  events: Event[] = [];
  requests: URL[] = [];
  keys = new Set<string | null>();
  toUs: string[] = [];
  /** Answers to give before the real ones. */
  first: Response[] = [];
  answers: ((body: Record<string, unknown>) => Response | undefined)[] = [];

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.origin !== "https://api.stripe.com") {
      this.toUs.push(`${url} ${JSON.stringify([...headers])} ${init?.body ?? ""}`);
      const made = init?.body ? this.answers.shift()?.(JSON.parse(String(init.body))) : undefined;
      return made ?? fetch(input, init);
    }
    this.requests.push(url);
    this.keys.add(headers.get("authorization"));
    return this.first.shift() ?? Response.json(this.page(url.searchParams));
  };

  page(query: URLSearchParams) {
    const types = query.getAll("types[]");
    let found = this.events.filter((e) =>
      types.includes(e.type) && e.created >= Number(query.get("created[gte]")) && e.created <= Number(query.get("created[lte]")));
    found = found.reverse().sort((a, b) => b.created - a.created);
    const after = query.get("starting_after");
    if (after) found = found.slice(found.findIndex((e) => e.id === after) + 1);
    const limit = Number(query.get("limit"));
    return { object: "list", data: found.slice(0, limit), has_more: found.length > limit };
  }

  client(options = {}) {
    return new StrictLedgerClient({ baseUrl, apiKey, fetch: this.fetch, retryDelayMs: 1, ...options });
  }
}

// ---------------------------------------------------------------------------

/** A line of an invoice, in cents: the subscription's item, what a change of plan left, or an extra. */
const line = (kind: string, amount: number, end: number, discount = 0) => ({
  description: "Jane's plan", amount, discount_amounts: discount ? [{ amount: discount, discount: "di_1" }] : [],
  parent: kind === "extra"
    ? { type: "invoice_item_details", invoice_item_details: { proration: false }, subscription_item_details: null }
    : { type: "subscription_item_details", subscription_item_details: { proration: kind === "proration", subscription: "sub_1" }, invoice_item_details: null },
  pricing: { price_details: { price: "price_1", product: "prod_1" } },
  period: { start: end - 30 * DAY, end },
});

await check("checkStripe shows what never arrived, changes nothing, and does it with fix", async () => {
  const stripe = new Stripe();
  const ledger = stripe.client();
  const [cus, sub, pi, bad] = [customer(), customer(), id("pi"), id("pi")];
  const re = refund(pi, 400);
  const ends = Math.floor(Date.now() / 1000) + 30 * DAY;
  const invoice = {
    id: id("in"), billing_reason: "subscription_cycle", total: 4900, currency: "usd", customer_name: "Jane Doe",
    parent: { subscription_details: { metadata: fields(sub, 5000) } },
    lines: { has_more: false, data: [line("item", 4900, ends)] },
  };
  stripe.events = [
    // A checkout is two events, and so is a refund: each is listed once.
    event("payment_intent.succeeded", intent(pi, cus, 1000), 5 * 3600),
    event("checkout.session.completed", { id: id("cs"), mode: "payment", payment_status: "paid", payment_intent: pi, amount_total: 1000, currency: "usd", client_reference_id: null, metadata: fields(cus, 1000) }, 5 * 3600),
    event("refund.created", re, 4 * 3600),
    event("refund.updated", re, 4 * 3600),
    event("invoice.paid", invoice, 3 * 3600),
    event("payment_intent.succeeded", intent(bad, cus, "1,000"), 2 * 3600),
    // Not ours, and a refund of it.
    event("payment_intent.succeeded", { id: "pi_other", amount: 700, currency: "usd", metadata: { plan: "gold" } }),
    event("refund.created", refund("pi_other", 700)),
    // Too new to say, and too old.
    event("payment_intent.succeeded", intent(id("pi"), cus, 7), 2 * MINUTE),
    event("payment_intent.succeeded", intent(id("pi"), cus, 9), 3 * DAY + 60),
  ];
  const seen = await ledger.checkStripe({ stripeKey });
  const short = (items: typeof seen.missing) => items.map((i) => [i.change, i.reason, i.paymentId, i.refundId, i.tenantId, i.credits]);
  const all = [["add", null, pi, null, cus, 1000], ["take_back", null, pi, re.id, null, null], ["add", null, invoice.id, null, sub, 5000]];
  const problem = [[null, "bad_credits", bad, null, cus, null]];
  assert.deepEqual([short(seen.missing), short(seen.problems), seen.fixed, seen.failed], [all, problem, [], []]);
  assert.deepEqual([seen.ok, seen.events, seen.handled, seen.oldStripeVersion], [false, 8, 0, null]);
  assert.equal(seen.missing[0]!.eventId, stripe.events[0]!.id);
  assert.equal(seen.missing[0]!.createdAt, new Date(stripe.events[0]!.created * 1000).toISOString());
  assert.ok(Date.parse(seen.to) - Date.parse(seen.from) === 3 * DAY * 1000 - 5 * MINUTE * 1000);
  for (const tenant of [cus, sub]) {
    await assert.rejects(ledger.getWallet(tenant), (e) => e instanceof StrictLedgerApiError && e.code === "wallet_not_found");
  }

  const fixed = await ledger.checkStripe({ stripeKey, fix: true });
  assert.deepEqual([short(fixed.fixed), short(fixed.problems), fixed.missing, fixed.ok], [all, problem, [], false]);
  assert.equal(fixed.handled, 0, "a second event of what was done now isn't handled before");
  assert.deepEqual([await ledger.getBalance(cus), await ledger.getBalance(sub)], [600, 5000]);

  const again = await ledger.checkStripe({ stripeKey, fix: true });
  assert.deepEqual([again.fixed, again.missing, again.handled], [[], [], 5]);
  assert.deepEqual([await ledger.getBalance(cus), await ledger.getBalance(sub)], [600, 5000]);
  // The old one is found when asked for.
  assert.deepEqual((await ledger.checkStripe({ stripeKey, days: 4 })).missing.map((i) => i.credits), [9]);

  // What went where. Nothing at all about a payment that isn't ours.
  assert.deepEqual([...stripe.keys], [`Bearer ${stripeKey}`]);
  const toUs = stripe.toUs.join("\n");
  assert.ok(toUs.includes(pi) && toUs.includes(invoice.id));
  for (const secret of [stripeKey, "Jane", "example.com", "Umeå", "order_note", "gold"]) assert.ok(!toUs.includes(secret), secret);
});

await check("checkStripe shows a dispute that Stripe lists before its payment", async () => {
  const stripe = new Stripe();
  const ledger = stripe.client();
  const [cus, pi, du] = [customer(), id("pi"), id("du")];
  stripe.events = [
    event("charge.dispute.funds_withdrawn", { id: du, payment_intent: pi, amount: 1000, currency: "usd", status: "needs_response" }),
    event("payment_intent.succeeded", intent(pi, cus, 100)),
  ];
  for (const fix of [false, true]) {
    const result = await ledger.checkStripe({ stripeKey, fix });
    const items = fix ? result.fixed : result.missing;
    assert.deepEqual(items.map((i) => [i.change, i.paymentId, i.refundId]), [["take_back", pi, du], ["add", pi, null]]);
  }
  assert.equal(await ledger.getBalance(cus), 0);
  assert.deepEqual([(await ledger.checkStripe({ stripeKey })).ok, stripe.requests.length], [true, 3]);
});

await check("checkStripe lists a payment that is added only once, not as a problem too", async () => {
  // The fields on the checkout, where they do nothing, and on the subscription.
  const stripe = new Stripe();
  const [cus, invoice] = [customer(), id("in")];
  const end = Math.floor(Date.now() / 1000) + 30 * DAY;
  stripe.events = [
    event("checkout.session.completed", { id: id("cs"), mode: "subscription", payment_status: "paid", invoice, subscription: id("sub"), metadata: fields(cus, 50) }),
    event("invoice.paid", { id: invoice, billing_reason: "subscription_create", total: 900, currency: "usd", parent: { subscription_details: { metadata: fields(cus, 50) } }, lines: { data: [{ period: { end } }] } }),
  ];
  const ledger = stripe.client();
  for (const fix of [false, true]) {
    const result = await ledger.checkStripe({ stripeKey, fix });
    assert.deepEqual([(fix ? result.fixed : result.missing).map((i) => i.paymentId), result.problems, result.ok], [[invoice], [], fix]);
  }
  assert.deepEqual([(await ledger.checkStripe({ stripeKey })).ok, await ledger.getBalance(cus)], [true, 50]);
});

await check("checkStripe goes by what a subscription's month costs, like the webhook", async () => {
  const stripe = new Stripe();
  const ledger = stripe.client();
  const end = Math.floor(Date.now() / 1000) + 30 * DAY;
  const invoice = (reason: string, total: number, data: unknown[]) => {
    const [cus, it] = [customer(), id("in")];
    stripe.events.push(event("invoice.paid", { id: it, billing_reason: reason, total, currency: "usd", parent: { subscription_details: { metadata: fields(cus, 50) } }, lines: { has_more: false, data } }));
    return it;
  };
  // A change to a cheaper plan, also as older versions of Stripe write it; then
  // a trial with a setup fee, and a full discount.
  const old = (kind: string, amount: number) => ({ ...line(kind, amount, end), parent: undefined, type: kind === "item" ? "subscription" : "invoiceitem", proration: kind === "proration" });
  const paid = [
    invoice("subscription_cycle", -1196, [line("proration", -4077, end), line("proration", 981, end), line("item", 1900, end)]),
    invoice("subscription_cycle", -1196, [old("proration", -4077), old("proration", 981), old("item", 1900)]),
  ];
  // A trial that's ended early; and one with a balance to pay with, which isn't.
  paid.push(invoice("subscription_update", 1900, [line("item", 1900, end)]));
  invoice("subscription_update", 1900, [line("item", 1900, end)]);
  Object.assign((stripe.events.at(-1) as { data: { object: object } }).data.object, { starting_balance: -1287 });
  invoice("subscription_create", 5000, [line("extra", 5000, end), line("item", 0, end)]);
  invoice("subscription_cycle", 0, [line("item", 1900, end, 1900)]);
  const { missing, problems } = await ledger.checkStripe({ stripeKey });
  assert.deepEqual([missing.map((i) => i.paymentId).sort(), problems], [[...paid].sort(), []]);
  // After many changes of seats, the month itself isn't in the event.
  stripe.events = [];
  const now = Math.floor(Date.now() / 1000);
  const many = invoice("subscription_cycle", 24_393, Array.from({ length: 10 }, (_, i) => line("proration", i % 2 ? 9000 : -7000, now)));
  const renewal = (stripe.events[0] as { data: { object: Record<string, unknown> & { lines: Record<string, unknown> } } }).data.object;
  renewal.lines.has_more = true;
  Object.assign(renewal, { period_start: now - 31 * DAY, period_end: now });
  const { fixed } = await ledger.checkStripe({ stripeKey, fix: true });
  assert.deepEqual(fixed.map((i) => i.paymentId), [many]);
  const { nextExpiryAt } = await ledger.getWallet(fixed[0]!.tenantId!);
  assert.ok(new Date(nextExpiryAt!).getTime() / 1000 > now + 31 * DAY, String(nextExpiryAt));
  // No text of a line, and no ids of products or prices.
  assert.doesNotMatch(JSON.stringify(stripe.toUs), /Jane|price_|prod_/);
});

await check("checkStripe reads every page and sends the oldest first", async () => {
  const stripe = new Stripe();
  const ledger = stripe.client();
  const cus = customer();
  // Oldest first, with many in the same second.
  stripe.events = Array.from({ length: 250 }, (_, i) => event("payment_intent.succeeded", intent(id("pi"), cus, 1), 9000 - Math.floor(i / 7)));
  const result = await ledger.checkStripe({ stripeKey, fix: true });
  assert.deepEqual(result.fixed.map((i) => i.eventId), stripe.events.map((e) => e.id));
  assert.deepEqual([result.ok, result.events, stripe.requests.length, stripe.toUs.length], [true, 250, 3, 3]);
  assert.equal(await ledger.getBalance(cus), 250);
  const again = await ledger.checkStripe({ stripeKey });
  assert.deepEqual([again.ok, again.handled], [true, 250]);
  // Nothing happened in Stripe: nothing to ask.
  const quiet = new Stripe();
  assert.deepEqual([(await quiet.client().checkStripe({ stripeKey })).ok, quiet.toUs], [true, []]);
});

await check("checkStripe tries again what couldn't be checked", async () => {
  const busy = (body: Record<string, unknown>) =>
    Response.json({ fixed: false, results: (body.events as Event[]).map((e) => ({ event_id: e.id, result: "failed", reason: "wallet_busy" })) });
  for (const [times, ok] of [[2, true], [3, false]] as const) {
    const stripe = new Stripe();
    const cus = customer();
    stripe.events = [event("payment_intent.succeeded", intent(id("pi"), cus, 5))];
    stripe.answers = Array.from({ length: times }, () => busy);
    const result = await stripe.client().checkStripe({ stripeKey, fix: true });
    assert.deepEqual([result.ok, result.fixed.length, result.failed.map((i) => i.reason)], ok ? [true, 1, []] : [false, 0, ["wallet_busy"]]);
  }
  // Stripe is slow or unwell for a moment.
  const stripe = new Stripe();
  stripe.first = [Response.json({ error: { message: "slow down" } }, { status: 429 }), new Response("<html>", { status: 502 })];
  assert.equal((await stripe.client().checkStripe({ stripeKey })).ok, true);
  assert.equal(stripe.requests.length, 3);
});

await check("checkStripe says it when the refunds may not be in the list", async () => {
  const stripe = new Stripe();
  stripe.events = [{ ...event("payment_intent.succeeded", { id: "pi_other" }), api_version: "2023-10-16" }];
  assert.equal((await stripe.client().checkStripe({ stripeKey })).oldStripeVersion, "2023-10-16");
});

await check("checkStripe refuses what can't work, and never shows the key", async () => {
  const stripe = new Stripe();
  const ledger = stripe.client();
  const refused = async (options: Parameters<typeof ledger.checkStripe>[0], message: RegExp) => {
    await assert.rejects(ledger.checkStripe(options), (error: unknown) => {
      assert.ok(error instanceof TypeError && message.test(error.message), String(error));
      assert.ok(!options.stripeKey || !String(error).includes(options.stripeKey.trim()));
      return true;
    });
  };
  await refused({ stripeKey: "" }, /empty/);
  await refused({ stripeKey: `${stripeKey}\n` }, /line breaks/);
  await refused({ stripeKey: "rk_test_x" }, /StrictLedger test key/);
  // The two keys mixed up: neither is sent to the wrong place.
  await refused({ stripeKey: apiKey }, /isn't a secret or restricted key/);
  assert.throws(() => stripe.client({ apiKey: stripeKey }), (e) => e instanceof TypeError && /is a Stripe key/.test(e.message) && !e.message.includes(stripeKey));
  for (const days of [0, 31, 1.5]) await refused({ stripeKey, days }, /1-30/);
  assert.equal(stripe.requests.length, 0);

  stripe.first = [Response.json({ error: { type: "invalid_request_error", message: "The provided key 'rk_live_***test' does not have the required permissions" } }, { status: 403 })];
  await assert.rejects(ledger.checkStripe({ stripeKey }), (e) => e instanceof StripeApiError && e.status === 403 && /required permissions/.test(e.message));
  assert.deepEqual([stripe.requests.length, stripe.toUs], [1, []]);

  // An answer that isn't a list is never "nothing is missing".
  stripe.first = [Response.json({ object: "something" })];
  await assert.rejects(ledger.checkStripe({ stripeKey }), /no list of events/);
  assert.equal(stripe.requests.length, 2);

  // Stopped by the caller.
  await assert.rejects(ledger.checkStripe({ stripeKey, signal: AbortSignal.abort(new Error("stop")) }), /stop/);
  assert.equal(stripe.requests.length, 2);
});

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "check-stripe-"));
/** Run the command, with `events` as Stripe's answer. */
function command(args: string[], events: Event[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const preload = join(dir, "stripe.mjs");
  writeFileSync(preload, `const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => String(url).startsWith("https://api.stripe.com/")
      ? Response.json({ data: ${JSON.stringify([...events].reverse())}, has_more: false }) : real(url, init);`);
  const cli = new URL("../cli.ts", import.meta.url).pathname;
  const vars = { PATH: process.env.PATH, STRICTLEDGER_BASE_URL: baseUrl, STRICTLEDGER_API_KEY: apiKey, STRIPE_API_KEY: stripeKey, ...env };
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", preload, cli, ...args], { env: vars }, (error, out, err) => {
      resolve({ code: error ? Number(error.code) : 0, out, err });
    });
  });
}

await check("the command shows, fixes and answers with the right exit code", async () => {
  const [cus, pi] = [customer(), id("pi")];
  const re = refund(pi, 500);
  const events = [event("payment_intent.succeeded", intent(pi, cus, 40)), event("refund.created", re)];
  const seen = await command(["check-stripe"], events);
  assert.equal(seen.code, 1, seen.err);
  assert.match(seen.out, /^Checked your live Stripe from .* UTC to .* UTC\.\n2 events/);
  assert.match(seen.out, new RegExp(`Missing \\(2\\):\n  add 40 credits to ${cus}: payment ${pi}, .* UTC\n  take back the credits of refund ${re.id} of payment ${pi}`));
  assert.match(seen.out, /Nothing was changed\. Add --fix/);

  const fixed = await command(["check-stripe", "--fix", "--days", "5"], events);
  assert.deepEqual([fixed.code, /Done now \(2\):/.test(fixed.out), /--fix/.test(fixed.out)], [0, true, false], fixed.out);
  const again = await command(["check-stripe", "--days=5"], events);
  assert.deepEqual([again.code, /2 of them were handled before\.\n\nNothing is missing\./.test(again.out)], [0, true], again.out);

  const problem = await command(["check-stripe", "--fix"], [event("payment_intent.succeeded", intent(id("pi"), cus, "many"))]);
  assert.deepEqual([problem.code, /Needs you \(1\):\n.*isn't a plain whole number/.test(problem.out)], [1, true], problem.out);

  // A refund that never arrived, of credits that are partly spent by now.
  const [spent, bought] = [customer(), id("pi")];
  const buys = event("payment_intent.succeeded", intent(bought, spent, 100));
  assert.equal((await command(["check-stripe", "--fix"], [buys])).code, 0);
  const ledger = new StrictLedgerClient({ baseUrl, apiKey });
  await ledger.charge(spent, 70);
  const partly = [buys, event("refund.created", refund(bought, 1000))];
  const before = await command(["check-stripe"], partly);
  assert.deepEqual([before.code, /already spent\. --fix takes back what's left\n\nNothing was changed\. Add --fix/.test(before.out), await ledger.getBalance(spent)], [1, true, 30], before.out);
  const taken = await command(["check-stripe", "--fix"], partly);
  assert.deepEqual([taken.code, /already spent$/m.test(taken.out), /--fix/.test(taken.out), await ledger.getBalance(spent)], [1, true, false, 0], taken.out);
  const done = await command(["check-stripe"], partly);
  assert.deepEqual([done.code, /\nNothing is missing\.$/m.test(done.out)], [0, true], done.out);

  // Refunds that Stripe may not list: never a plain "nothing is missing".
  const old = await command(["check-stripe"], [{ ...buys, api_version: "2023-10-16" }]);
  assert.deepEqual([old.code, /version is 2023-10-16\./.test(old.out), /Nothing is missing among the events Stripe listed\./.test(old.out)], [0, true, true], old.out);

  for (const [args, env, message] of [
    [[], {}, /say what to do/],
    [["check-stripe"], { STRICTLEDGER_API_KEY: stripeKey }, /is a Stripe key/],
    [["check-stripe", "--fx"], {}, /no option --fx/],
    [["check-stripe", "--days", "31"], {}, /1 to 30/],
    [["check-stripe", "--days"], {}, /1 to 30/],
    [["check"], {}, /no command check/],
    [["check-stripe"], { STRIPE_API_KEY: "" }, /STRIPE_API_KEY isn't set/],
    [["check-stripe"], { STRIPE_API_KEY: "sk_test_abc" }, /StrictLedger test key/],
    [["check-stripe"], { STRICTLEDGER_API_KEY: "sl_live_wrong" }, /401/],
  ] as const) {
    const r = await command([...args], events, env);
    assert.deepEqual([r.code, r.out, message.test(r.err)], [2, "", true], `${args}: ${r.err}`);
    assert.ok(!r.err.includes(stripeKey) && !r.err.includes(apiKey) && !r.err.includes("sk_test_abc"));
  }
  const help = await command(["--help"], []);
  assert.deepEqual([help.code, help.out.includes("STRIPE_API_KEY")], [0, true]);
});

rmSync(dir, { recursive: true });
console.log(`\n${passed} passed`);
