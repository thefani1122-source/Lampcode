/**
 * The two payment bugs that are about WHO, not about how much. Run by `npm test`.
 *
 * amount-from-client catches a user choosing their own price. These catch a
 * user skipping the price (`status: "paid"` straight off the request body) and
 * a user moving someone else's money (a refund route with no ownership check).
 *
 * The negative cases carry the weight here. A server setting `status:
 * "pending"` itself is exactly the correct shape, and a rule that shouted at
 * every `status:` would make the whole pack unreadable — and an unread pack
 * finds nothing at all.
 */
import { findPaymentGaps, formatPaymentGaps, tallyPaymentGaps } from "../src/verify/payment-rules.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}
const kinds = (files: Record<string, string>): string[] =>
  findPaymentGaps(files).map((f) => f.kind);

// ═══ 1. Entitlement written from the request body ══════════════════════════
{
  const direct = {
    "src/routes/orders.ts":
      `app.post("/orders", async (req, res) => {\n` +
      `  const order = await db.insert(orders).values({ itemId: req.body.itemId, status: req.body.status });\n` +
      `  res.json(order);\n});`,
  };
  ok("a status read straight off the request is caught",
     kinds(direct).includes("paid-state-from-client"), JSON.stringify(kinds(direct)));

  const oneHop = {
    "src/routes/profile.ts":
      `app.post("/profile", async (req, res) => {\n` +
      `  const { plan, name } = req.body;\n` +
      `  await db.update(users).set({ name, plan });\n` +
      `  res.json({ ok: true });\n});`,
  };
  ok("a plan destructured out of the body one hop earlier is caught",
     kinds(oneHop).includes("paid-state-from-client"), JSON.stringify(kinds(oneHop)));

  const supabase = {
    "src/api/upgrade.ts":
      `export async function POST(request: Request) {\n` +
      `  const body = await request.json();\n` +
      `  await supabase.from("users").update({ is_pro: body.is_pro }).eq("id", body.id);\n` +
      `  return Response.json({ ok: true });\n}`,
  };
  ok("is_pro from a parsed body is caught", kinds(supabase).includes("paid-state-from-client"),
     JSON.stringify(kinds(supabase)));

  const found = findPaymentGaps(direct);
  ok("it is exact — the value demonstrably comes from the caller",
     found[0]?.confidence === "exact", JSON.stringify(found[0]));
  ok("and the detail says no payment provider is involved at all",
     /no payment provider is involved/.test(found[0]?.detail ?? ""));
}

// ═══ 2. What must NOT be reported ══════════════════════════════════════════
{
  const serverSet = {
    "src/routes/orders.ts":
      `app.post("/orders", async (req, res) => {\n` +
      `  const order = await db.insert(orders).values({ itemId: req.body.itemId, status: "pending" });\n` +
      `  res.json(order);\n});`,
  };
  ok("a status the SERVER sets as a literal is correct and is not reported",
     !kinds(serverSet).includes("paid-state-from-client"), JSON.stringify(kinds(serverSet)));

  const boolLiteral = {
    "src/routes/a.ts":
      `app.post("/x", async (req, res) => {\n` +
      `  await db.update(users).set({ is_paid: true });\n});`,
  };
  ok("a boolean literal is not reported", !kinds(boolLiteral).includes("paid-state-from-client"));

  const notPersisted = {
    "src/lib/view.ts":
      `export function render(req) {\n` +
      `  const { status } = req.body;\n` +
      `  return { status };\n}`,
  };
  ok("an entitlement field that is never written to storage is not reported",
     !kinds(notPersisted).includes("paid-state-from-client"), JSON.stringify(kinds(notPersisted)));

  const fromWebhook = {
    "src/routes/hook.ts":
      `app.post("/webhook", async (req, res) => {\n` +
      `  const event = stripe.webhooks.constructEvent(req.rawBody, sig, secret);\n` +
      `  const status = event.data.object.payment_status;\n` +
      `  await db.update(orders).set({ status }).where(eq(orders.id, event.data.object.metadata.orderId));\n` +
      `  const seen = await db.select().from(events).where(eq(events.id, event.id));\n` +
      `  res.json({ ok: true });\n});`,
  };
  ok("a status taken from a VERIFIED webhook event is not reported — that is the correct source",
     !kinds(fromWebhook).includes("paid-state-from-client"), JSON.stringify(kinds(fromWebhook)));
}

// ═══ 3. Refund with nothing limiting it to its owner ═══════════════════════
{
  const open = {
    "src/routes/refund.ts":
      `app.post("/refund", async (req, res) => {\n` +
      `  const refund = await stripe.refunds.create({ payment_intent: req.body.paymentIntentId });\n` +
      `  res.json(refund);\n});`,
  };
  ok("a refund route with no ownership and no admin check is caught",
     kinds(open).includes("refund-without-ownership-check"), JSON.stringify(kinds(open)));
  const found = findPaymentGaps(open);
  const refund = found.find((f) => f.kind === "refund-without-ownership-check");
  ok("it is likely, never exact — the evidence is an absence",
     refund?.confidence === "likely", JSON.stringify(refund));
  ok("and it says to look the row up WITH the owner condition, not compare afterwards",
     /look it up WITH the owner/.test(refund?.detail ?? ""));
  ok("and it says what to do if the check is in middleware",
     /lives in middleware/.test(refund?.detail ?? ""));

  const owned = {
    "src/routes/refund.ts":
      `app.post("/refund", async (req, res) => {\n` +
      `  const order = await db.select().from(orders)\n` +
      `    .where(and(eq(orders.id, req.body.orderId), eq(orders.userId, req.user.id)));\n` +
      `  await stripe.refunds.create({ payment_intent: order.paymentIntentId });\n` +
      `  res.json({ ok: true });\n});`,
  };
  ok("an ownership-scoped refund is not reported",
     !kinds(owned).includes("refund-without-ownership-check"), JSON.stringify(kinds(owned)));

  const adminOnly = {
    "src/routes/admin-refund.ts":
      `app.post("/admin/refund", requireAdmin, async (req, res) => {\n` +
      `  await stripe.refunds.create({ payment_intent: req.body.paymentIntentId });\n` +
      `  res.json({ ok: true });\n});`,
  };
  ok("an admin-gated refund console is a legitimate design and is not reported",
     !kinds(adminOnly).includes("refund-without-ownership-check"), JSON.stringify(kinds(adminOnly)));

  const cancel = {
    "src/routes/cancel.ts":
      `app.post("/cancel", async (req, res) => {\n` +
      `  await stripe.subscriptions.cancel(req.body.subscriptionId);\n` +
      `  res.json({ ok: true });\n});`,
  };
  ok("cancelling a subscription counts too — the access moves, not the money",
     kinds(cancel).includes("refund-without-ownership-check"), JSON.stringify(kinds(cancel)));

  const library = {
    "src/lib/stripe-helpers.ts":
      `export async function refundOrder(intentId: string) {\n` +
      `  return stripe.refunds.create({ payment_intent: intentId });\n}`,
  };
  ok("a helper that receives no request is not an endpoint and is not reported",
     !kinds(library).includes("refund-without-ownership-check"), JSON.stringify(kinds(library)));
}

// ═══ 4. The pack still reports the older kinds, and orders by severity ═════
{
  const both = {
    "src/routes/pay.ts":
      `app.post("/pay", async (req, res) => {\n` +
      `  const { amount } = req.body;\n` +
      `  await stripe.paymentIntents.create({ amount, currency: "usd" });\n` +
      `  res.json({ ok: true });\n});`,
    "src/routes/refund.ts":
      `app.post("/refund", async (req, res) => {\n` +
      `  await stripe.refunds.create({ payment_intent: req.body.id });\n` +
      `  res.json({ ok: true });\n});`,
  };
  const order = kinds(both);
  ok("amount-from-client still fires", order.includes("amount-from-client"), JSON.stringify(order));
  ok("and it sorts ahead of the refund finding",
     order.indexOf("amount-from-client") < order.indexOf("refund-without-ownership-check"),
     JSON.stringify(order));
  const tally = tallyPaymentGaps(findPaymentGaps(both));
  ok("the tally counts both kinds",
     tally["amount-from-client"] === 1 && tally["refund-without-ownership-check"] === 1,
     JSON.stringify(tally));
  ok("the report still states that nothing here called a provider",
     /UNVERIFIED/.test(formatPaymentGaps(findPaymentGaps(both))));
}

// ═══ 5. This repo's own files produce nothing ══════════════════════════════
{
  // The pack runs on every build, so a finding here is noise on every build.
  const { readFileSync } = await import("node:fs");
  const own: Record<string, string> = {};
  for (const p of [
    "src/build/run-fast-build.ts", "src/server/routes/projects.ts",
    "src/agents/tools/github-writes.ts", "src/verify/payment-rules.ts",
    "src/agents/tools/rest-writes.ts", "src/server/index.ts",
  ]) { try { own[p] = readFileSync(p, "utf8"); } catch { /* not present */ } }
  const noise = findPaymentGaps(own).filter(
    (f) => f.kind === "paid-state-from-client" || f.kind === "refund-without-ownership-check",
  );
  ok("no finding on this repo's own route and tool files",
     noise.length === 0, JSON.stringify(noise.map((f) => `${f.path}:${f.line} ${f.kind}`)));
}

console.log(failures === 0 ? "\nAll payment-authz cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
