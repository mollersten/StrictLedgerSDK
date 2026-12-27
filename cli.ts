#!/usr/bin/env node
/**
 * The package's command: `npx strictledger-sdk check-stripe`, which is
 * `checkStripe` for a terminal or a nightly job.
 */
import { StrictLedgerClient, type StripeCheckItem, type StripeCheckResult } from "./index.ts";

// All this needs of Node, instead of a dependency on its types.
declare const process: { argv: string[]; env: Record<string, string | undefined>; exitCode?: number };

const HELP = `Find Stripe payments, refunds and disputes that never arrived in StrictLedger.

  npx strictledger-sdk check-stripe           shows what's missing, changes nothing
  npx strictledger-sdk check-stripe --fix     adds and takes back the credits too

Options:
  --days <1-30>   how far back to look (default 3)
  --fix           do what's missing
  --help          show this

It reads two environment variables:
  STRIPE_API_KEY         a key of your Stripe that can read events. It's only sent to Stripe.
  STRICTLEDGER_API_KEY   your StrictLedger key: a live key for live payments, a test key for a sandbox

Exit code: 0 when all is well, 1 when something is missing or needs you, 2 when it couldn't run.`;

const REASONS: Record<string, string> = {
  no_customer: "it doesn't say for whom: strictledger_customer is missing",
  bad_credits: "its strictledger_credits isn't a plain whole number, such as 1000",
  not_on_subscription: "its credits are on the checkout, and belong in subscription_data.metadata",
  customer_deleted: "this customer was deleted less than 30 days ago",
  customer_limit: "your plan's number of customers is reached",
  balance_limit: "the balance would become larger than a balance can be",
  period_over: "the invoice's period is already over",
  already_spent: "some of the credits it takes back were already spent",
  other_currency: "it's in another currency than the payment, so its share isn't known",
  unknown_amount: "your own code added these credits without saying what was paid",
};

/** A refund that takes back less than its share: the rest is still to be done. */
const PARTLY = "already_spent";

class UsageError extends Error {}

function readArgs(args: string[]): { days: number; fix: boolean } | "help" {
  let days = 3;
  let fix = false;
  const [command, ...rest] = args;
  if (args.includes("--help") || args.includes("-h")) return "help";
  // Not a success: a nightly job that lost its command would look fine.
  if (command === undefined) throw new UsageError("say what to do: check-stripe");
  if (command !== "check-stripe") throw new UsageError(`there's no command ${command}`);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--fix") fix = true;
    else if (arg === "--days" || arg.startsWith("--days=")) {
      const value = arg === "--days" ? rest[++i] : arg.slice("--days=".length);
      days = value !== undefined && /^\d{1,2}$/.test(value) ? Number(value) : 0;
      if (days < 1 || days > 30) throw new UsageError("--days takes a number from 1 to 30");
    } else throw new UsageError(`there's no option ${arg}`);
  }
  return { days, fix };
}

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new UsageError(`${name} isn't set`);
  return value;
}

/** `2026-12-26 03:12 UTC`. */
const time = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

function line(item: StripeCheckItem, fix: boolean): string {
  const kind = item.type.startsWith("charge.dispute.") ? "dispute" : "refund";
  const what = item.refundId ? `${kind} ${item.refundId} of payment ${item.paymentId}` : `payment ${item.paymentId ?? item.eventId}`;
  const when = time(item.createdAt);
  const rest = !fix && item.reason === PARTLY ? ". --fix takes back what's left" : "";
  if (item.reason) return `  ${what}, ${when}: ${REASONS[item.reason] ?? item.reason}${rest}`;
  if (item.change === "add") return `  add ${item.credits} credits to ${item.tenantId}: ${what}, ${when}`;
  return `  ${item.change === "give_back" ? "give back" : "take back"} the credits of ${what}, ${when}`;
}

function report(result: StripeCheckResult, fix: boolean, testMode: boolean): string {
  const lines = [
    `Checked your ${testMode ? "Stripe sandbox" : "live Stripe"} from ${time(result.from)} to ${time(result.to)}.`,
    `${result.events} events about payments, refunds and disputes. ${result.handled} of them were handled before.`,
  ];
  const section = (title: string, items: StripeCheckItem[]): void => {
    if (items.length) lines.push("", `${title} (${items.length}):`, ...items.map((item) => line(item, fix)));
  };
  section("Missing", result.missing);
  section("Done now", result.fixed);
  section("Needs you", result.problems);
  section("Couldn't be checked now, run it again", result.failed);
  if (result.oldStripeVersion) {
    lines.push("", `Your Stripe account's default API version is ${result.oldStripeVersion}. Before 2024-10-28, Stripe may leave refunds of card payments out of its events, so this check may not see them.`);
  }
  const more = result.missing.length > 0 || result.problems.some((item) => item.reason === PARTLY);
  if (more && !fix) lines.push("", "Nothing was changed. Add --fix to do what's missing.");
  if (result.ok && !result.fixed.length) {
    lines.push("", result.oldStripeVersion ? "Nothing is missing among the events Stripe listed." : "Nothing is missing.");
  }
  return lines.join("\n");
}

try {
  const args = readArgs(process.argv.slice(2));
  if (args === "help") {
    console.log(HELP);
  } else {
    const stripeKey = env("STRIPE_API_KEY");
    const ledger = new StrictLedgerClient({
      apiKey: env("STRICTLEDGER_API_KEY"),
      baseUrl: process.env.STRICTLEDGER_BASE_URL || undefined,
    });
    const result = await ledger.checkStripe({ stripeKey, ...args });
    console.log(report(result, args.fix, ledger.testMode));
    process.exitCode = result.ok ? 0 : 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  if (error instanceof UsageError) console.error("\nnpx strictledger-sdk --help shows how to use it.");
  process.exitCode = 2;
}
