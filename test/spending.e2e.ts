// End-to-end checks of spending limits (setLimits, getSpending, `spender`)
// against a running StrictLedger. Start a local server on the local database
// (never the real one):
//   (cd ../backend && BIND_ADDR=127.0.0.1:8080 scripts/with-local-db.sh cargo run --bin backend)
// and give it a key for an account without limits (admin create-account
// --plan paid --hourly-actions unlimited --monthly-actions unlimited --rate-limit unlimited).
// usage: TL_BASE_URL=http://127.0.0.1:8080 TL_KEY_FILE=path/to/key node test/spending.e2e.ts
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { InsufficientCreditsError, SpendingLimitError, StrictLedgerApiError, StrictLedgerClient } from "../index.ts";

// These checks create and delete data. Refuse anything but a local server.
{
  const host = new URL(process.env.TL_BASE_URL ?? "http://127.0.0.1:8080").hostname;
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host)) {
    console.error(`refusing to run against ${host}: point TL_BASE_URL at a local server`);
    process.exit(2);
  }
}

const apiKey = readFileSync(process.env.TL_KEY_FILE!, "utf8").trim();
const baseUrl = process.env.TL_BASE_URL ?? "http://127.0.0.1:8080";
const ledger = new StrictLedgerClient({ baseUrl, apiKey });
const run = Date.now().toString(36);
let n = 0;
async function company(credits: number): Promise<string> {
  const id = `spend_${run}_${++n}`;
  await ledger.addCredits(id, credits);
  return id;
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

async function limited(promise: Promise<unknown>, spender: string, period: string, limit: number, used: number): Promise<SpendingLimitError> {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  assert.ok(error instanceof SpendingLimitError, String(error));
  assert.ok(!(error instanceof InsufficientCreditsError), "more credits wouldn't help");
  assert.deepEqual([error.status, error.code], [403, "spending_limit_reached"]);
  assert.deepEqual([error.spender, error.period, error.limit, error.used], [spender, period, limit, used]);
  assert.ok(error.message.includes(spender));
  return error;
}

await check("a CEO without a limit and two employees with 200 each share one balance", async () => {
  const b = await company(1000);
  for (const user of ["user:b", "user:c"]) {
    assert.deepEqual(await ledger.setLimits(b, user, { month: 200 }), {
      spender: user, limits: { day: null, week: null, month: 200, total: null }, limitsFrom: user, used: { day: 0, week: 0, month: 0, total: 0 },
    });
  }
  await ledger.charge(b, 200, { spender: "user:b" });
  const error = await limited(ledger.charge(b, 1, { spender: "user:b" }), "user:b", "month", 200, 200);
  assert.equal(error.requestedCredits, 1);
  assert.match(error.resetsAt!, /^\d{4}-\d\d-01T00:00:00Z$/);
  await ledger.charge(b, 700, { spender: "user:a" });
  // A ceiling, not a reserved share.
  await assert.rejects(ledger.charge(b, 101, { spender: "user:c" }), (e) => e instanceof InsufficientCreditsError && e.availableCredits === 100);
  await ledger.charge(b, 100, { spender: "user:c" });

  const { spenders, resetsAt } = await ledger.getSpending(b);
  assert.deepEqual(spenders.map((s) => [s.spender, s.used.month, s.limits.month, s.limitsFrom]), [
    ["user:a", 700, null, null], ["user:b", 200, 200, "user:b"], ["user:c", 100, 200, "user:c"],
  ]);
  assert.equal(resetsAt.month, error.resetsAt);
  assert.equal(await ledger.getBalance(b), 0);
});

await check("every way to charge takes a spender, and counts what the work really used", async () => {
  const c = await company(1000);
  const used = async (spender: string) => (await ledger.getSpending(c, { spender })).spenders[0]!.used.day;
  await ledger.setLimits(c, "agent:1", { day: 100 });
  const both = { spender: ["agent:1", "project:p"] };
  assert.equal(await ledger.meter(c, 100, (use) => { use(30); return "done"; }, both), "done");
  assert.equal(await used("agent:1"), 30);
  // The work doesn't start when there's no room for the most it may use.
  await limited(ledger.meter(c, 71, () => assert.fail("the work ran"), both), "agent:1", "day", 100, 30);
  // It fails: nothing is used.
  await assert.rejects(ledger.meter(c, 70, () => { throw new Error("no"); }, both), /no/);
  assert.equal(await used("agent:1"), 30);

  const buy = () => ledger.chargeOnce(c, "report:1", 40, () => "report", both);
  assert.deepEqual([await buy(), await buy()], ["report", "report"], "paid once, and then owned");
  assert.equal(await used("agent:1"), 70);
  await limited(ledger.chargeOnce(c, "report:2", 40, () => assert.fail("it was made"), both), "agent:1", "day", 100, 70);
  assert.equal(await ledger.chargeOnce(c, "report:1", 999, () => "report", both), "report", "owned, so no room is needed");

  await ledger.withCreditHold({ tenantId: c, estimateCredits: 20, ...both }, () => 25);
  assert.equal(await used("agent:1"), 95, "work that is done is charged");
  const { chargeId } = await ledger.charge(c, 5, both);
  await limited(ledger.charge(c, 1, both), "agent:1", "day", 100, 100);
  await ledger.refund(c, chargeId);
  assert.deepEqual([await used("agent:1"), await used("project:p")], [95, 95]);

  // `reserve` says it instead of throwing, as for too few credits.
  const hold = await ledger.reserve({ tenantId: c, estimateCredits: 6, ...both });
  assert.ok(!hold.allowed);
  assert.deepEqual([hold.error, hold.requestedCredits, hold.availableCredits, hold.spendingLimit?.used], ["spending_limit_reached", 6, 905, 95]);
  assert.deepEqual((await ledger.reserve({ tenantId: c, estimateCredits: 906 })).allowed, false);
});

await check("limits for a kind, one kind at a time, and taking limits away", async () => {
  const c = await company(500);
  await ledger.setLimits(c, "user:*", { month: 50, day: null });
  await limited(ledger.charge(c, 51, { spender: "user:9" }), "user:9", "month", 50, 0);
  const [fresh] = (await ledger.getSpending(c, { spender: "user:9" })).spenders;
  assert.deepEqual([fresh!.limits.month, fresh!.limitsFrom, fresh!.used.total], [50, "user:*", 0]);
  await ledger.charge(c, 50, { spender: ["user:9", "run:1"] });
  assert.deepEqual((await ledger.getSpending(c, { kind: "run" })).spenders.map((s) => s.spender), ["run:1"]);
  assert.equal((await ledger.getSpending(c, { kind: "user" })).spenders.length, 2);
  await ledger.setLimits(c, "user:*", {});
  await ledger.charge(c, 60, { spender: "user:9" });
  assert.equal((await ledger.getSpending(c, { spender: "user:9" })).spenders[0]!.used.month, 110);
  // Naming nobody is as if it wasn't there.
  await ledger.charge(c, 1, { spender: [] });
});

await check("fifty charges at once stop exactly at the limit, and a raised limit lets the same key through", async () => {
  const c = await company(1000);
  await ledger.setLimits(c, "agent:x", { total: 20 });
  const results = await Promise.allSettled(Array.from({ length: 50 }, () => ledger.charge(c, 1, { spender: "agent:x" })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 20);
  for (const r of results) assert.ok(r.status === "fulfilled" || r.reason instanceof SpendingLimitError);
  const order = { spender: "agent:x", idempotencyKey: "order_1" };
  const error = await limited(ledger.charge(c, 5, order), "agent:x", "total", 20, 20);
  assert.equal(error.resetsAt, null);
  await ledger.setLimits(c, "agent:x", { total: 25 });
  const first = await ledger.charge(c, 5, order);
  assert.deepEqual(await ledger.charge(c, 5, order), first);
  assert.equal(await ledger.getBalance(c), 975);
});

await check("a customer's data has their spenders, and wrong input is refused", async () => {
  const c = await company(100);
  await ledger.setLimits(c, "user:1", { week: 30 });
  await ledger.charge(c, 10, { spender: ["user:1", "project:z"] });
  const data = await ledger.getCustomerData(c);
  assert.deepEqual(data.charges[0]!.spenders, ["project:z", "user:1"]);
  const day = new Date().toISOString().slice(0, 10);
  assert.deepEqual(data.spenders.map((s) => [s.spender, s.limits.week, s.days]), [
    ["user:1", 30, [{ day, credits: 10 }]], ["project:z", null, [{ day, credits: 10 }]],
  ]);
  const commit = data.ledger.find((e) => e.entryType === "COMMIT");
  assert.deepEqual(commit!.metadata.spenders, ["project:z", "user:1"]);

  await assert.rejects(ledger.setLimits(c, "user:1", { day: -1 }), TypeError);
  await assert.rejects(ledger.setLimits(c, "user:1", { day: 1.5 }), TypeError);
  await assert.rejects(ledger.setLimits("", "user:1", {}), TypeError);
  const code = (expected: string) => (e: unknown) => e instanceof StrictLedgerApiError && e.code === expected;
  // A misspelt period must not look like a limit that is set.
  await assert.rejects(ledger.setLimits(c, "user:1", { hour: 5 } as object), code("invalid_request"));
  await assert.rejects(ledger.charge(c, 1, { spender: "user:*" }), code("invalid_spender"));
  await assert.rejects(ledger.getSpending(`${c}_nobody`), code("wallet_not_found"));
  await assert.rejects(ledger.setLimits(`${c}_nobody`, "user:1", { day: 1 }), code("wallet_not_found"));
  await assert.rejects(ledger.getSpending(c, { spender: "user:1", kind: "user" }), code("invalid_query"));
  await ledger.deleteCustomer(c);
  await assert.rejects(ledger.getSpending(c), code("wallet_not_found"));
});

console.log(`\n${passed} passed`);
