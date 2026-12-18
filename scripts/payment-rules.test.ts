/**
 * The four payment bugs that cost money. Run by `npm test`.
 *
 * Every rule here has a negative case written from the code a careful
 * developer would write, for the same reason as the framework pack: a payments
 * check that cries wolf gets switched off, and then the one that mattered goes
 * unread too.
 */
import { readFileSync } from "node:fs";
import {
  findPaymentGaps,
  formatPaymentGaps,
  tallyPaymentGaps,
  type PaymentFinding,
  type PaymentKind,
} from "../src/verify/payment-rules.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const kinds = (f: readonly PaymentFinding[]): PaymentKind[] => f.map((x) => x.kind);
const has = (f: readonly PaymentFinding[], kind: PaymentKind): boolean => f.some((x) => x.kind === kind);
const only = (files: Record<string, string>, kind: PaymentKind): PaymentFinding[] =>
  findPaymentGaps(files).filter((f) => f.kind === kind);

// ═══ 1. The customer sets the price ════════════════════════════════════════
{
  const findings = only({
    "server/routes/checkout.ts": [
      'import Stripe from "stripe";',
      "const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);",
      "export async function createIntent(req: Request, res: Response) {",
      "  const intent = await stripe.paymentIntents.create({",
      "    amount: req.body.amount,",
      "    currency: 'usd',",
      "  });",
      "  res.json({ clientSecret: intent.client_secret });",
      "}",
    ].join("\n"),
  }, "amount-from-client");
  ok("an amount read straight off the request body is reported", findings.length === 1,
     JSON.stringify(findings));
  ok("and it is exact — the code demonstrably does this", findings[0]?.confidence === "exact");
  ok("the detail makes the consequence concrete, with the number",
     /one cent/.test(findings[0]?.detail ?? ""), findings[0]?.detail);
  ok("and says the tests will not catch it",
     /every test sends the right number/.test(findings[0]?.detail ?? ""));
  ok("the fix tells you what the client MAY send",
     /item ids and quantities/.test(findings[0]?.detail ?? ""));
}
{
  // The shape real code is written in: destructured first, used later, with
  // nothing at the use site saying where it came from.
  const findings = only({
    "app/api/checkout/route.ts": [
      "export async function POST(req: Request) {",
      "  const { amount, currency, items } = await req.json();",
      "  const session = await stripe.checkout.sessions.create({",
      "    mode: 'payment',",
      "    line_items: [{ price_data: { currency, unit_amount: amount, product_data: { name: 'Cart' } }, quantity: 1 }],",
      "  });",
      "  return Response.json({ url: session.url });",
      "}",
    ].join("\n"),
  }, "amount-from-client");
  ok("an amount destructured from the body and used later is still reported",
     findings.length === 1, JSON.stringify(findings));
  ok("and the detail names the variable AND where it came from",
     /`amount` was taken from the request body/.test(findings[0]?.detail ?? ""),
     findings[0]?.detail);
}
{
  const findings = findPaymentGaps({
    "server/routes/checkout.ts": [
      "export async function createIntent(req: Request, res: Response) {",
      "  const { productId, quantity } = req.body;",
      "  const product = await db.query('select price_cents from products where id = $1', [productId]);",
      "  const intent = await stripe.paymentIntents.create({",
      "    amount: product.price_cents * quantity,",
      "    currency: 'usd',",
      "  });",
      "  res.json({ clientSecret: intent.client_secret });",
      "}",
    ].join("\n"),
  });
  ok("a price looked up on the server is correct and not reported",
     !has(findings, "amount-from-client"), JSON.stringify(kinds(findings)));
}
{
  const findings = findPaymentGaps({
    "src/components/Cart.tsx": [
      "export function Cart({ items }: { items: Item[] }) {",
      "  const total = items.reduce((sum, i) => sum + i.price * i.qty, 0);",
      "  return <div>Total: {total}</div>;",
      "}",
    ].join("\n"),
  });
  ok("a total computed for DISPLAY is not a charge and is not reported",
     !has(findings, "amount-from-client"), JSON.stringify(kinds(findings)));
}
{
  // An `amount` field in an object that is not a charge call.
  const findings = findPaymentGaps({
    "server/routes/log.ts": [
      "export async function record(req: Request) {",
      "  await analytics.track({ event: 'viewed', amount: req.body.amount });",
      "}",
    ].join("\n"),
  });
  ok("an amount from the request on a NON-payment call is out of scope here",
     !has(findings, "amount-from-client"), JSON.stringify(kinds(findings)));
}
{
  const findings = findPaymentGaps({
    "server/routes/refund.ts": [
      "export async function refund(req: Request) {",
      "  const amount = await computeRefundCents(req.body.orderId);",
      "  await stripe.charges.create({ amount, currency: 'usd' });",
      "}",
    ].join("\n"),
  });
  ok("an amount derived via a server call from a client ID is not reported",
     !has(findings, "amount-from-client"), JSON.stringify(kinds(findings)));
}

// ═══ 2. Anyone can POST "paid" ═════════════════════════════════════════════
{
  const findings = only({
    "server/routes/webhook.ts": [
      "export async function handleWebhook(req: Request, res: Response) {",
      "  const event = req.body;",
      "  if (event.type === 'checkout.session.completed') {",
      "    await db.from('subscriptions').insert({ user_id: event.data.object.client_reference_id });",
      "  }",
      "  res.json({ received: true });",
      "}",
    ].join("\n"),
  }, "webhook-no-signature-check");
  ok("a webhook handler with no signature verification is reported", findings.length === 1,
     JSON.stringify(findings));
  ok("the detail says what an attacker gets, in product terms",
     /grant the subscription/.test(findings[0]?.detail ?? ""), findings[0]?.detail);
  ok("it is 'likely', because it rests on an ABSENCE",
     findings[0]?.confidence === "likely");
  ok("and it says so, with the condition that would clear it",
     /absence of a check/.test(findings[0]?.detail ?? "") &&
     /middleware/.test(findings[0]?.detail ?? ""));
}
{
  const findings = findPaymentGaps({
    "server/routes/webhook.ts": [
      "export async function handleWebhook(req: Request, res: Response) {",
      "  let event;",
      "  try {",
      "    event = stripe.webhooks.constructEvent(req.rawBody, req.headers['stripe-signature'], secret);",
      "  } catch { return res.status(400).send('bad signature'); }",
      "  await db.from('processed_events').upsert({ id: event.id });",
      "  res.json({ received: true });",
      "}",
    ].join("\n"),
  });
  ok("a verified, idempotent, raw-body webhook produces nothing at all",
     findings.length === 0, JSON.stringify(kinds(findings)));
}
{
  const findings = findPaymentGaps({
    "src/lib/stripe-client.ts": [
      "export const stripe = { key: process.env.NEXT_PUBLIC_STRIPE_KEY };",
      "export function formatPrice(cents: number) { return `$${(cents / 100).toFixed(2)}`; }",
    ].join("\n"),
  });
  ok("a file merely NAMED for a provider, that receives nothing, is not a handler",
     findings.length === 0, JSON.stringify(kinds(findings)));
}

// ═══ 3. One payment, credited twice ════════════════════════════════════════
{
  const findings = only({
    "server/routes/stripe-webhook.ts": [
      "export async function POST(req: Request) {",
      "  const event = stripe.webhooks.constructEvent(await req.text(), sig, secret);",
      "  if (event.type === 'invoice.paid') {",
      "    await db.from('credits').insert({ user: event.data.object.customer, amount: 100 });",
      "  }",
      "  return Response.json({ ok: true });",
      "}",
    ].join("\n"),
  }, "webhook-not-idempotent");
  ok("a verified webhook that writes with no event-keyed guard is reported",
     findings.length === 1, JSON.stringify(findings));
  ok("the detail states the TEST for whether it is fixed",
     /must leave exactly/.test(findings[0]?.detail ?? ""), findings[0]?.detail);
  ok("and names why a retry happens at all",
     /on a deploy that happened/.test(findings[0]?.detail ?? ""));
}
{
  const findings = findPaymentGaps({
    "server/routes/stripe-webhook.ts": [
      "export async function POST(req: Request) {",
      "  const event = stripe.webhooks.constructEvent(await req.text(), sig, secret);",
      "  const seen = await db.from('webhook_events').select('id').eq('id', event.id).maybeSingle();",
      "  if (seen) return Response.json({ ok: true, duplicate: true });",
      "  await db.from('webhook_events').insert({ id: event.id });",
      "  await db.from('credits').insert({ user: event.data.object.customer, amount: 100 });",
      "  return Response.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  ok("an event-id guard clears the idempotency finding",
     !has(findings, "webhook-not-idempotent"), JSON.stringify(kinds(findings)));
}
{
  const findings = findPaymentGaps({
    "server/routes/hook.ts": [
      "export async function POST(req: Request) {",
      "  const event = stripe.webhooks.constructEvent(await req.text(), sig, secret);",
      "  await db.from('credits').upsert({ id: event.data.object.id, amount: 100 }, { onConflict: 'id' });",
      "  return Response.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  ok("an upsert on a stable key clears it too — there is more than one correct fix",
     !has(findings, "webhook-not-idempotent"), JSON.stringify(kinds(findings)));
}
{
  const findings = findPaymentGaps({
    "server/routes/webhook-readonly.ts": [
      "export async function POST(req: Request) {",
      "  const event = stripe.webhooks.constructEvent(await req.text(), sig, secret);",
      "  console.log('event', event.type);",
      "  return Response.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  ok("a webhook that writes NOTHING cannot double-apply and is not reported",
     !has(findings, "webhook-not-idempotent"), JSON.stringify(kinds(findings)));
}

// ═══ 4. Verification that can never pass ═══════════════════════════════════
{
  const findings = only({
    "server/routes/webhook.ts": [
      "app.post('/webhook', async (req, res) => {",
      "  const event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);",
      "  await db.from('webhook_events').insert({ id: event.id });",
      "  res.json({ ok: true });",
      "});",
    ].join("\n"),
  }, "webhook-body-already-parsed");
  ok("verifying a signature over an already-parsed body is reported", findings.length === 1,
     JSON.stringify(findings));
  ok("the detail names the symptom, which is what someone will search for",
     /400 forever/.test(findings[0]?.detail ?? ""), findings[0]?.detail);
  ok("and names the usual upstream cause",
     /app\.use\(express\.json\(\)\)/.test(findings[0]?.detail ?? ""));
}
{
  const findings = findPaymentGaps({
    "server/routes/webhook.ts": [
      "app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {",
      "  const event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);",
      "  await db.from('webhook_events').upsert({ id: event.id });",
      "  res.json({ ok: true });",
      "});",
    ].join("\n"),
  });
  ok("the same route with express.raw is correct", findings.length === 0,
     JSON.stringify(kinds(findings)));
}
{
  const findings = findPaymentGaps({
    "server/routes/webhook.ts": [
      "export async function POST(req: Request) {",
      "  const raw = await req.text();",
      "  const event = stripe.webhooks.constructEvent(raw, sig, secret);",
      "  await db.from('events').upsert({ id: event.id });",
      "  return Response.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  ok("req.text() in a Route Handler is the raw body and is correct",
     findings.length === 0, JSON.stringify(kinds(findings)));
}
{
  // A handler with no verification at all should NOT also be told its body is
  // parsed wrong — the first finding is the one to act on.
  const findings = findPaymentGaps({
    "server/routes/webhook.ts": "app.post('/webhook', (req, res) => { save(req.body); res.end(); });",
  });
  ok("an unverified webhook is not also told to fix its body parsing",
     !has(findings, "webhook-body-already-parsed"), JSON.stringify(kinds(findings)));
}

// ═══ Python ════════════════════════════════════════════════════════════════
{
  const findings = only({
    "app/webhooks.py": [
      "@app.post('/stripe/webhook')",
      "async def stripe_webhook(request: Request):",
      "    payload = await request.json()",
      "    db.execute('insert into credits values (%s)', (payload['customer'],))",
      "    return {'ok': True}",
    ].join("\n"),
  }, "webhook-no-signature-check");
  ok("an unverified FastAPI webhook is reported", findings.length === 1, JSON.stringify(findings));
}
{
  const findings = only({
    "app/webhooks.py": [
      "@app.post('/stripe/webhook')",
      "async def stripe_webhook(request: Request):",
      "    payload = await request.json()",
      "    event = stripe.Webhook.construct_event(payload, sig_header, secret)",
      "    db.execute('insert into processed_events values (%s)', (event.id,))",
      "    return {'ok': True}",
    ].join("\n"),
  }, "webhook-body-already-parsed");
  ok("construct_event over request.json() is reported for Python too", findings.length === 1,
     JSON.stringify(findings));
  ok("and the fix names request.body()", /await request\.body\(\)/.test(findings[0]?.detail ?? ""));
}
{
  const findings = findPaymentGaps({
    "app/webhooks.py": [
      "@app.post('/stripe/webhook')",
      "async def stripe_webhook(request: Request):",
      "    payload = await request.body()",
      "    event = stripe.Webhook.construct_event(payload, sig_header, secret)",
      "    db.execute('insert into processed_events values (%s) on conflict do nothing', (event.id,))",
      "    return {'ok': True}",
    ].join("\n"),
  });
  ok("the correct Python handler produces nothing", findings.length === 0,
     JSON.stringify(kinds(findings)));
}
{
  const findings = findPaymentGaps({
    "tests/test_webhooks.py": "@app.post('/webhook')\nasync def h(request):\n    return await request.json()",
  });
  ok("Python test files are skipped", findings.length === 0, JSON.stringify(kinds(findings)));
}

// ═══ Reporting ═════════════════════════════════════════════════════════════
{
  const findings = findPaymentGaps({
    "server/webhook.test.ts": "app.post('/webhook', (req, res) => { save(req.body); });",
  });
  ok("TypeScript test files are skipped", findings.length === 0, JSON.stringify(kinds(findings)));
}
{
  const findings = findPaymentGaps({
    "server/broken.ts": "export async function POST(req) { const x = await stripe.charges.create({ amount: req.body.a",
  });
  ok("a file that does not parse cleanly does not throw", Array.isArray(findings));
}
{
  const files: Record<string, string> = {
    "server/checkout.ts":
      "export async function go(req) { await stripe.paymentIntents.create({ amount: req.body.amount }); }",
  };
  for (let i = 0; i < 9; i += 1) {
    files[`server/hook${i}.ts`] = "app.post('/webhook', (req, res) => { res.end(); });";
  }
  const findings = findPaymentGaps(files);
  ok("the per-kind cap holds at 5",
     findings.filter((f) => f.kind === "webhook-no-signature-check").length === 5,
     JSON.stringify(tallyPaymentGaps(findings)));
  ok("and the amount finding is reported first, above nine noisier ones",
     findings[0]?.kind === "amount-from-client", JSON.stringify(kinds(findings)));
}
{
  const clean = formatPaymentGaps([]);
  ok("a clean result says what was checked", /whether webhook signatures are verified/.test(clean));
  ok("AND that the flow is UNVERIFIED end to end, because nothing called a provider",
     /UNVERIFIED/.test(clean) && /no real charge/.test(clean), clean);
  const report = formatPaymentGaps(findPaymentGaps({
    "server/checkout.ts":
      "export async function go(req) { await stripe.paymentIntents.create({ amount: req.body.amount }); }",
  }));
  ok("a report with findings carries the same limit at the end", /UNVERIFIED/.test(report));
  ok("and prints confidence per finding", /\[exact\] amount-from-client/.test(report), report);
}
{
  const tally = tallyPaymentGaps([
    { kind: "amount-from-client", path: "a", line: 1, detail: "", confidence: "exact" },
    { kind: "webhook-not-idempotent", path: "b", line: 1, detail: "", confidence: "likely" },
    { kind: "webhook-not-idempotent", path: "c", line: 1, detail: "", confidence: "likely" },
  ]);
  ok("the tally counts per kind",
     tally["amount-from-client"] === 1 && tally["webhook-not-idempotent"] === 2,
     JSON.stringify(tally));
}

// ═══ Against this repository's own source ══════════════════════════════════
{
  const files: Record<string, string> = {};
  for (const relative of [
    "src/build/run-fast-build.ts",
    "src/verify/payment-rules.ts",
    "src/verify/security.ts",
    "src/agents/dispatcher.ts",
  ]) files[relative] = readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
  const findings = findPaymentGaps(files);
  ok("the pack is quiet on four real files from this repo, payment-rules.ts included",
     findings.length === 0, findings.map((f) => `${f.kind} ${f.path}:${f.line}`).join("; "));
}

// ═══ The surfaces it reaches ═══════════════════════════════════════════════
{
  const read = (relative: string): string =>
    readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

  const reviewUnits = read("src/verify/review-units.ts");
  ok("prePass runs the payment pack too",
     /for \(const f of findPaymentGaps\(files\)\)/.test(reviewUnits));

  const tool = read("src/agents/tools/find-wiring-gaps.ts");
  ok("the build-time tool returns the payment section",
     /findPaymentGaps\(files\)/.test(tool) && /formatPaymentGaps/.test(tool));
  ok("and only when a payment path exists at all", /payments\.length > 0/.test(tool));

  const build = read("src/build/run-fast-build.ts");
  ok("the build records payment findings alongside the framework ones",
     /tallyPaymentGaps\(paymentGaps\)/.test(build));
  ok("and they are logged as a WARNING, not info — these cost money",
     /logger\.warn\([\s\S]{0,400}framework\/payment rule findings/.test(build));
  ok("each pack is computed once per build, not once per use",
     /const paymentGaps = findPaymentGaps\(allFiles\);/.test(build) &&
     (build.match(/findPaymentGaps\(allFiles\)/g) ?? []).length === 1,
     `calls=${(build.match(/findPaymentGaps\(allFiles\)/g) ?? []).length}`);
}

console.log(failures === 0 ? "\nAll payment-rule cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
