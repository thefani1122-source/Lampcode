import ts from "typescript";
import { OWNER_SCOPE_RE } from "./tenant-isolation.js";

/**
 * Payments: the bugs that cost money rather than uptime.
 *
 * This file exists because, measured 2026-12-03, nothing in this repo checked
 * anything about payments. `security.ts` scans for a leaked `sk_live_` key and
 * the system prompt tells the model to verify webhook signatures — that is the
 * whole of it. A generated checkout flow could take the price from the browser
 * and no gate here would say a word.
 *
 * The rules below are not a security sweep. They are the four things that go
 * wrong in a payment integration written quickly, chosen because each one is
 * silent: the app works, the happy path passes, the demo is convincing, and the
 * loss shows up in the ledger.
 *
 *   1. The amount comes from the client.      The customer sets the price.
 *   2. The webhook signature is not verified. Anyone can POST "paid".
 *   3. The webhook is not idempotent.         One payment, credited twice.
 *   4. The body was parsed before signing.    Verification always fails.
 *
 * Why these are rules and not a fuzz target: this never sends a request to a
 * payment provider. A probe against a real payments API can charge a card,
 * refund one, or trip a fraud rule on the owner's account, and the fact that a
 * test key exists is not a reason to find out at runtime what reading the code
 * already answers. `input-fuzz.ts` is read-only over GET for the same reason,
 * and this is the line past which even read-only is the wrong instrument.
 *
 * Free: no model call, no sandbox, no network.
 */

export type PaymentKind =
  | "amount-from-client"
  | "webhook-no-signature-check"
  | "webhook-not-idempotent"
  | "webhook-body-already-parsed"
  | "paid-state-from-client"
  | "refund-without-ownership-check";

export type PaymentFinding = {
  kind: PaymentKind;
  path: string;
  line: number;
  detail: string;
  /** "exact" — the code demonstrably does this. "likely" — the finding rests
   *  partly on the ABSENCE of a guard, which is weaker evidence than its
   *  presence and is labelled as such. */
  confidence: "exact" | "likely";
};

const TS_LIKE_RE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;
const PY_RE = /\.py$/i;
const TEST_RE = /\.(?:test|spec)\.[tj]sx?$/i;
const PY_TEST_RE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i;

function scriptKindFor(path: string): ts.ScriptKind {
  if (/\.tsx$/i.test(path)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(path)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parse(path: string, content: string): ts.SourceFile | null {
  try {
    return ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, scriptKindFor(path));
  } catch {
    return null;
  }
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function enclosingFunction(node: ts.Node): ts.Node | undefined {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (
      ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) ||
      ts.isArrowFunction(p) || ts.isMethodDeclaration(p)
    ) return p;
  }
  return undefined;
}

// ───────────────────────────────────────────────────────────────────────────
// 1. The amount comes from the client
// ───────────────────────────────────────────────────────────────────────────

/** Reading the request directly. */
const REQUEST_SOURCE_RE = /\b(?:req|request|ctx\.request)\s*\.\s*(?:body|query|params)\b/;
/** Reading it through a parse call — Next.js Route Handlers and Hono both. */
const REQUEST_PARSE_RE = /\b(?:req|request|c)\s*\.\s*(?:json|formData|text|parseBody)\s*\(/;

function readsTheRequest(text: string): boolean {
  return REQUEST_SOURCE_RE.test(text) || REQUEST_PARSE_RE.test(text);
}

/**
 * Identifiers in one function that hold data the CLIENT sent.
 *
 * This exists because the dangerous shape is almost never written inline. Real
 * code destructures first — `const { amount, currency } = await req.json()` —
 * and then passes `amount` several lines later, by which point nothing at the
 * use site says where it came from. A rule that only matched `req.body.amount`
 * at the use site would miss every real instance of this bug.
 *
 * One hop, deliberately. Following a value through helper functions and across
 * modules needs the type checker and a call graph, and the honest trade is a
 * rule that is certain about the common shape over one that is vague about all
 * of them.
 */
/** Objects a request arrives on. */
const REQUEST_ROOTS = new Set(["req", "request", "c", "ctx"]);

/**
 * The identifier an expression is ultimately reached through.
 *
 * This is what separates "the client supplied this VALUE" from "the client
 * supplied an ARGUMENT and the server computed the value", and the difference
 * is the whole rule. `req.body.amount` is rooted at `req`; so is
 * `req.body.items.map(...)` and `await req.json()`. But
 * `await computeRefundCents(req.body.orderId)` is rooted at
 * `computeRefundCents` — a server function, which is exactly the correct
 * pattern: take the id from the client, look the money up yourself.
 */
function expressionRoot(expr: ts.Expression): string | null {
  let current: ts.Expression = expr;
  for (let depth = 0; depth < 24; depth++) {
    if (ts.isCallExpression(current) || ts.isNewExpression(current)) { current = current.expression; continue; }
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) { current = current.expression; continue; }
    if (ts.isAwaitExpression(current) || ts.isParenthesizedExpression(current)) { current = current.expression; continue; }
    if (ts.isNonNullExpression(current) || ts.isAsExpression(current)) { current = current.expression; continue; }
    break;
  }
  return ts.isIdentifier(current) ? current.text : null;
}

function clientTaintedNames(fn: ts.Node, source: ts.SourceFile): Set<string> {
  const tainted = new Set<string>();
  walk(fn, (node) => {
    if (!ts.isVariableDeclaration(node) || !node.initializer) return;
    const initializer = node.initializer.getText(source);
    if (!readsTheRequest(initializer)) return;
    // The text mentions the request, but that is not enough: a server function
    // CALLED with a value off the request returns whatever the server computed,
    // and treating that as client data would report the correct pattern as the
    // bug. Measured by an existing negative case —
    // `const amount = await computeRefundCents(req.body.orderId)` — which
    // started failing the moment shorthand properties were handled, because
    // until then no spelling in the tests reached this path.
    const root = expressionRoot(node.initializer);
    if (root === null || !REQUEST_ROOTS.has(root)) return;
    if (ts.isIdentifier(node.name)) {
      tainted.add(node.name.text);
      return;
    }
    if (ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        if (ts.isIdentifier(element.name)) tainted.add(element.name.text);
      }
    }
  });
  return tainted;
}

/** The tainted names of the function around a node, computed once per function. */
function taintedAround(
  node: ts.Node,
  source: ts.SourceFile,
  cache: Map<ts.Node, Set<string>>,
): Set<string> {
  const fn = enclosingFunction(node);
  if (fn === undefined) return new Set();
  let tainted = cache.get(fn);
  if (tainted === undefined) {
    tainted = clientTaintedNames(fn, source);
    cache.set(fn, tainted);
  }
  return tainted;
}

/** Charge fields. `unit_amount` and `amount_total` are the Checkout spellings. */
const AMOUNT_FIELD_RE = /^(?:amount|unit_amount|amount_total|amount_decimal|unitAmount|price|total|subtotal)$/;

/** Calls that actually move money, so an amount inside one is the charge. */
const CHARGE_CALL_RE =
  /\b(?:paymentIntents|checkout\.sessions|charges|subscriptions|invoiceItems|transfers|payouts|prices|orders|transactions)\s*\.\s*(?:create|update|capture)$/;

function chargeCallAround(node: ts.Node, source: ts.SourceFile): ts.CallExpression | undefined {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isCallExpression(p) && CHARGE_CALL_RE.test(p.expression.getText(source))) return p;
  }
  return undefined;
}

/**
 * The amount charged is taken from the request.
 *
 * Of everything in this file this is the one that is not merely a risk. The
 * app works perfectly: the customer opens the checkout, the request carries
 * `amount: 1`, and the charge is one cent. Every test passes, because the
 * tests send the amount the UI sends.
 */
function amountFromClient(path: string, source: ts.SourceFile): PaymentFinding[] {
  const out: PaymentFinding[] = [];
  const taintCache = new Map<ts.Node, Set<string>>();

  walk(source, (node) => {
    // `{ amount }` — the most idiomatic spelling in JavaScript, and the one
    // this rule missed until its own test caught it. A shorthand property is
    // NOT a PropertyAssignment in the AST, so the walk below never saw it: the
    // flagship payment rule was blind to `const { amount } = req.body` followed
    // by `create({ amount })`, which is how most code actually reads.
    if (ts.isShorthandPropertyAssignment(node)) {
      const field = node.name.text;
      if (!AMOUNT_FIELD_RE.test(field)) return;
      const charge = chargeCallAround(node, source);
      if (charge === undefined) return;
      if (!taintedAround(node, source, taintCache).has(field)) return;
      out.push({
        kind: "amount-from-client",
        path,
        line: lineOf(source, node),
        confidence: "exact",
        detail:
          `the \`${field}\` passed to \`${charge.expression.getText(source)}\` is not computed on ` +
          `the server — \`${field}\` was taken from the request body earlier in this function and ` +
          `passed straight through by shorthand (\`{ ${field} }\`). Whoever is holding the browser ` +
          `decides what they pay: change the request to \`${field}: 1\` and the charge is one cent. ` +
          `Nothing here will look broken, because the UI does send the right number and every ` +
          `test sends the right number too. The server must look the price up itself — read the ` +
          `product or plan by its id from the database and compute the total from that. Take the ` +
          `item ids and quantities from the client; never the money.`,
      });
      return;
    }
    if (!ts.isPropertyAssignment(node)) return;
    const field = node.name.getText(source).replace(/['"]/g, "");
    if (!AMOUNT_FIELD_RE.test(field)) return;

    const charge = chargeCallAround(node, source);
    if (charge === undefined) return;

    const valueText = node.initializer.getText(source);
    let reason: string | null = null;

    if (readsTheRequest(valueText)) {
      reason = `it is read straight off the request (\`${valueText.slice(0, 80)}\`)`;
    } else if (ts.isIdentifier(node.initializer) || ts.isPropertyAccessExpression(node.initializer)) {
      const fn = enclosingFunction(node);
      if (fn !== undefined) {
        let tainted = taintCache.get(fn);
        if (tainted === undefined) {
          tainted = clientTaintedNames(fn, source);
          taintCache.set(fn, tainted);
        }
        const root = ts.isIdentifier(node.initializer)
          ? node.initializer.text
          : rootIdentifier(node.initializer);
        if (root !== null && tainted.has(root)) {
          reason =
            `it comes from \`${valueText.slice(0, 60)}\`, and \`${root}\` was taken from the ` +
            `request body earlier in this function`;
        }
      }
    }

    if (reason === null) return;
    out.push({
      kind: "amount-from-client",
      path,
      line: lineOf(source, node),
      confidence: "exact",
      detail:
        `the \`${field}\` passed to \`${charge.expression.getText(source)}\` is not computed on the ` +
        `server — ${reason}. Whoever is holding the browser decides what they pay: change the ` +
        `request to \`${field}: 1\` and the charge is one cent. Nothing here will look broken, ` +
        `because the UI does send the right number and every test sends the right number too. ` +
        `The server must look the price up itself — read the product or plan by its id from the ` +
        `database and compute the total from that. Take the item ids and quantities from the ` +
        `client; never the money.`,
    });
  });
  return out;
}

function rootIdentifier(node: ts.PropertyAccessExpression): string | null {
  let current: ts.Expression = node;
  while (ts.isPropertyAccessExpression(current)) current = current.expression;
  return ts.isIdentifier(current) ? current.text : null;
}

// ───────────────────────────────────────────────────────────────────────────
// 2–4. Webhooks
// ───────────────────────────────────────────────────────────────────────────

const WEBHOOK_PATH_RE = /webhook|\bhooks?\b|stripe|paddle|lemonsqueezy|razorpay/i;
/** Signature verification, as each provider spells it. */
const SIGNATURE_CHECK_RE =
  /\b(?:constructEvent|constructEventAsync|construct_event|verifyHeader|verify_signature|verifyWebhook|verifySignature|Webhook\s*\(\s*\)|createHmac|timingSafeEqual|svix|unmarshal)\b/;
const RAW_BODY_RE = /\bexpress\.raw\b|\bbodyParser\.raw\b|\brawBody\b|\breq\.text\s*\(|\brequest\.text\s*\(|\barrayBuffer\s*\(/;
const WRITE_CALL_RE =
  /\.(?:insert|update|upsert|create|createMany|delete|save|increment|decrement|set|add)\s*\(|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b/i;
/** Anything that makes replaying the same event harmless. */
const IDEMPOTENCY_GUARD_RE =
  /\bevent\.id\b|\bevent\[["']id["']\]\b|\bupsert\b|\bonConflict\b|\bON\s+CONFLICT\b|\bidempoten\w*|\balready[_ ]?(?:processed|handled|seen)\b|\bprocessed_events?\b|\bwebhook_events?\b|\bdistinct_id\b|\bdeduplicat\w*/i;

/**
 * Shapes that RECEIVE an HTTP request. Required before any webhook rule fires,
 * because a file that merely mentions a payment provider — a price formatter, a
 * client-side key — is not a handler and telling it to verify a signature is
 * noise.
 */
const RECEIVES_REQUEST_RE = new RegExp([
  String.raw`\b(?:app|router|server|api)\s*\.\s*post\s*\(`,     // Express / Hono
  String.raw`\bexport\s+(?:async\s+)?(?:function\s+)?POST\b`,    // Next.js Route Handler
  String.raw`@(?:app|router)\.post\s*\(`,                        // FastAPI
  String.raw`\(\s*req\b[^)]{0,80}\bres\b`,                       // (req, res)
  String.raw`\(\s*(?:req|request)\s*:\s*(?:Request|NextRequest)\b`,
  String.raw`\basync\s+def\s+\w+\s*\(\s*request\b`,            // Starlette / FastAPI
].join("|"));

/**
 * Does this file handle an incoming webhook at all?
 *
 * The line-by-line scan for a quoted route path is not fussiness. The first
 * draft matched `/["'\`][^"'\`]*webhook[^"'\`]*["'\`]/` over the whole file, and a
 * negated character class spans newlines — so ANY quote anywhere before the
 * word "webhook" and any quote after it matched. It reported
 * `src/server/routes/build.ts`, which mentions webhooks only in a comment and
 * inside an unrelated regex. Caught by this file's own case against real
 * sources from this repo, which is exactly what that case is for.
 */
function looksLikeWebhookHandler(path: string, content: string): boolean {
  if (!RECEIVES_REQUEST_RE.test(content)) return false;
  if (SIGNATURE_CHECK_RE.test(content)) return true;
  if (WEBHOOK_PATH_RE.test(path)) return true;
  return content.split("\n").some((line) =>
    // A route path in quotes, on one line, and not inside a comment.
    /["'][^"'\n]*webhook[^"'\n]*["']/i.test(line) && !/^\s*(?:\/\/|\*|#)/.test(line),
  );
}

function webhookFindings(path: string, content: string, source: ts.SourceFile | null): PaymentFinding[] {
  if (!looksLikeWebhookHandler(path, content)) return [];
  const out: PaymentFinding[] = [];
  const lineFor = (re: RegExp): number => {
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i]!)) return i + 1;
    return 1;
  };

  if (!SIGNATURE_CHECK_RE.test(content)) {
    out.push({
      kind: "webhook-no-signature-check",
      path,
      line: 1,
      confidence: "likely",
      detail:
        `this file receives webhook requests and never verifies a signature — no ` +
        `\`constructEvent\`, no HMAC comparison, nothing. The endpoint is public by necessity, so ` +
        `anyone who can guess its URL can POST a body that says a payment succeeded, and the app ` +
        `will believe it: grant the subscription, ship the order, credit the balance. Verify the ` +
        `signature against the provider's webhook secret as the FIRST thing the handler does, ` +
        `before reading a single field, and return 400 when it fails. (Reported as "likely" ` +
        `because it rests on the absence of a check — if the verification happens in middleware ` +
        `or a shared helper, say so there and this goes quiet.)`,
    });
  }

  if (WRITE_CALL_RE.test(content) && !IDEMPOTENCY_GUARD_RE.test(content)) {
    out.push({
      kind: "webhook-not-idempotent",
      path,
      line: lineFor(WRITE_CALL_RE),
      confidence: "likely",
      detail:
        `this webhook handler writes to the database and nothing here keys that write to the ` +
        `event's identity. Providers RETRY — on a timeout, on a 500, on a deploy that happened ` +
        `mid-request, and sometimes on a network blip with the first delivery already committed. ` +
        `Stripe says so outright and sends the same \`event.id\` each time. So the same payment ` +
        `arrives twice and this credits it twice, ships it twice, emails it twice. The test for ` +
        `whether it is fixed is one sentence: delivering the same event twice must leave exactly ` +
        `the state delivering it once does. Store \`event.id\` in a table with a unique ` +
        `constraint and return 200 early when it is already there, or make the write itself an ` +
        `upsert on a key derived from the event. (Reported as "likely": a guard elsewhere in the ` +
        `request path would not be visible here.)`,
    });
  }

  if (source !== null && SIGNATURE_CHECK_RE.test(content) && !RAW_BODY_RE.test(content)) {
    // A signature is computed over the BYTES received. If a JSON parser has
    // already turned them into an object, re-serializing produces different
    // bytes — different key order, different whitespace — and the comparison
    // cannot match.
    const parsesJson = /\breq\.body\b|\brequest\.body\b|await\s+(?:req|request|c)\.json\s*\(/.test(content);
    if (parsesJson) {
      out.push({
        kind: "webhook-body-already-parsed",
        path,
        line: lineFor(/\breq\.body\b|\brequest\.body\b|\.json\s*\(/),
        confidence: "likely",
        detail:
          `this handler verifies a webhook signature but reads the body as PARSED JSON. A ` +
          `signature is computed over the exact bytes the provider sent; once a JSON parser has ` +
          `turned them into an object, serializing it again gives different bytes — different ` +
          `key order, different whitespace — and verification fails every single time, for ` +
          `every event. The usual symptom is a webhook endpoint that returns 400 forever while ` +
          `the code looks right, and it is normally caused by a global \`app.use(express.json())\` ` +
          `upstream rather than by anything in this file. Register this ONE route with a raw ` +
          `body parser — \`express.raw({ type: "application/json" })\` before the handler, or ` +
          `\`await req.text()\` in a Next.js Route Handler — and pass those bytes to the ` +
          `verification call.`,
      });
    }
  }
  return out;
}

const PY_SIGNATURE_RE = /\bconstruct_event\b|\bverify_header\b|\bhmac\.(?:new|compare_digest)\b/;
const PY_PARSED_BODY_RE = /await\s+request\.json\s*\(\s*\)/;
const PY_RAW_BODY_RE = /await\s+request\.body\s*\(\s*\)/;

function pyWebhookFindings(path: string, content: string): PaymentFinding[] {
  if (!looksLikeWebhookHandler(path, content)) return [];
  const out: PaymentFinding[] = [];
  const lines = content.split("\n");
  const lineFor = (re: RegExp): number => {
    for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i]!)) return i + 1;
    return 1;
  };

  if (!PY_SIGNATURE_RE.test(content)) {
    out.push({
      kind: "webhook-no-signature-check",
      path,
      line: 1,
      confidence: "likely",
      detail:
        `this route receives webhook requests and never verifies a signature. The endpoint is ` +
        `public by necessity, so anyone who can guess its URL can POST a body that says a ` +
        `payment succeeded. Call \`stripe.Webhook.construct_event(payload, sig_header, secret)\` ` +
        `(or the provider's equivalent) as the first thing the handler does, and raise a 400 ` +
        `when it fails.`,
    });
  }
  if (PY_SIGNATURE_RE.test(content) && PY_PARSED_BODY_RE.test(content) && !PY_RAW_BODY_RE.test(content)) {
    out.push({
      kind: "webhook-body-already-parsed",
      path,
      line: lineFor(PY_PARSED_BODY_RE),
      confidence: "likely",
      detail:
        `this handler verifies a signature but reads the body with \`await request.json()\`. The ` +
        `signature covers the exact bytes that arrived; a parsed dict re-serialized gives ` +
        `different bytes and verification fails for every event, forever. Use ` +
        `\`payload = await request.body()\` and pass those raw bytes to \`construct_event\`.`,
    });
  }
  if (WRITE_CALL_RE.test(content) && !IDEMPOTENCY_GUARD_RE.test(content)) {
    out.push({
      kind: "webhook-not-idempotent",
      path,
      line: lineFor(WRITE_CALL_RE),
      confidence: "likely",
      detail:
        `this webhook handler writes to the database and nothing keys that write to the event's ` +
        `identity. Providers retry, and send the same event id each time, so the same payment ` +
        `arrives twice and is credited twice. Delivering the same event twice must leave exactly ` +
        `the state delivering it once does — store the event id with a unique constraint and ` +
        `return early when it is already present.`,
    });
  }
  return out;
}

// ───────────────────────────────────────────────────────────────────────────

/**
 * Fields that decide what someone is entitled to. Setting one of these from
 * the request body is the same class of bug as taking the amount from the
 * client, and it skips the payment entirely rather than discounting it.
 */
const ENTITLEMENT_FIELD_RE =
  /^(?:status|payment_status|paymentStatus|paid|is_paid|isPaid|plan|planId|plan_id|tier|role|credits|balance|subscription_status|subscriptionStatus|is_pro|isPro|is_premium|isPremium|premium|entitlement|access_level|accessLevel)$/;

/** Storing a row, in the spellings a generated app uses. */
const PERSIST_CALL_RE =
  /\b(?:insert|insertMany|insertOne|update|updateOne|updateMany|upsert|create|createMany|createOne|set|save|put)\b/;

/** The call that persists this object, if there is one above it. */
function persistCallAround(node: ts.Node, source: ts.SourceFile): ts.CallExpression | undefined {
  let current: ts.Node | undefined = node.parent;
  for (let depth = 0; current !== undefined && depth < 8; depth++, current = current.parent) {
    if (ts.isCallExpression(current) && PERSIST_CALL_RE.test(current.expression.getText(source))) {
      return current;
    }
  }
  return undefined;
}

/**
 * Entitlement written from the request body.
 *
 * `amount-from-client` catches a user choosing their own price. This catches a
 * user skipping the price: POST the order with `status: "paid"`, or the
 * profile with `plan: "pro"`, and the server writes it. The difference matters
 * because no payment provider is involved at all, so nothing in a Stripe
 * dashboard ever shows it and the only trace is a row that says paid.
 *
 * The same one-hop taint `amount-from-client` uses, because the shape is the
 * same: a value destructured out of `req.body` and handed to a write.
 */
function paidStateFromClient(path: string, source: ts.SourceFile): PaymentFinding[] {
  const out: PaymentFinding[] = [];
  const taintCache = new Map<ts.Node, Set<string>>();

  walk(source, (node) => {
    // `.set({ name, plan })` after `const { plan } = req.body`.
    if (ts.isShorthandPropertyAssignment(node)) {
      const field = node.name.text;
      if (!ENTITLEMENT_FIELD_RE.test(field)) return;
      if (persistCallAround(node, source) === undefined) return;
      if (!taintedAround(node, source, taintCache).has(field)) return;
      out.push({
        kind: "paid-state-from-client",
        path,
        line: lineOf(source, node),
        confidence: "exact",
        detail:
          `\`${field}\` is written to storage from a value the caller supplied — it was taken from ` +
          `the request body earlier in this function and passed through by shorthand ` +
          `(\`{ ${field} }\`). This is not a discount, it is a bypass: the request can simply say ` +
          `\`${field}\` is paid, or pro, or admin, and no payment provider is involved, so nothing ` +
          `in a Stripe or Paddle dashboard will ever show it. The server must set this field ` +
          `itself — on a verified webhook, or after its own successful charge — and must never ` +
          `accept it as input.`,
      });
      return;
    }
    if (!ts.isPropertyAssignment(node)) return;
    const field = node.name.getText(source).replace(/['"]/g, "");
    if (!ENTITLEMENT_FIELD_RE.test(field)) return;

    const persist = persistCallAround(node, source);
    if (persist === undefined) return;

    const valueText = node.initializer.getText(source);
    // A literal is the correct shape: `status: "pending"` set by the server is
    // exactly what this rule wants to see, so it must never be reported.
    if (ts.isStringLiteralLike(node.initializer) || ts.isNumericLiteral(node.initializer)) return;
    if (node.initializer.kind === ts.SyntaxKind.TrueKeyword) return;
    if (node.initializer.kind === ts.SyntaxKind.FalseKeyword) return;

    let reason: string | null = null;
    if (readsTheRequest(valueText)) {
      reason = `it is read straight off the request (\`${valueText.slice(0, 80)}\`)`;
    } else if (ts.isIdentifier(node.initializer) || ts.isPropertyAccessExpression(node.initializer)) {
      const fn = enclosingFunction(node);
      if (fn !== undefined) {
        let tainted = taintCache.get(fn);
        if (tainted === undefined) {
          tainted = clientTaintedNames(fn, source);
          taintCache.set(fn, tainted);
        }
        const root = ts.isIdentifier(node.initializer)
          ? node.initializer.text
          : rootIdentifier(node.initializer);
        if (root !== null && tainted.has(root)) {
          reason = `\`${root}\` was taken from the request body earlier in this function`;
        }
      }
    }
    if (reason === null) return;

    out.push({
      kind: "paid-state-from-client",
      path,
      line: lineOf(source, node),
      confidence: "exact",
      detail:
        `\`${field}\` is written to storage from a value the caller supplied — ${reason}. This is ` +
        `not a discount, it is a bypass: the request can simply say \`${field}\` is paid, or pro, ` +
        `or admin, and no payment provider is involved, so nothing in a Stripe or Paddle ` +
        `dashboard will ever show it. The only trace is a row claiming to be paid. The server ` +
        `must set this field itself — on a verified webhook, or after its own successful charge ` +
        `— and must never accept it as input. Take the item ids from the client; never the ` +
        `entitlement.`,
    });
  });
  return out;
}

/** Undoing or ending a payment: the money leaves, or the access does. */
const REFUND_CALL_RE = new RegExp([
  String.raw`\brefunds?\s*\.\s*(?:create|issue)\s*\(`,
  String.raw`\bpaymentIntents\s*\.\s*cancel\s*\(`,
  String.raw`\bsubscriptions?\s*\.\s*(?:cancel|del|delete)\s*\(`,
  String.raw`\bcancelSubscription\s*\(`,
  String.raw`\bcreateRefund\s*\(|\brefundPayment\s*\(|\bissueRefund\s*\(`,
  String.raw`\bcharges?\s*\.\s*refund\s*\(`,
].join("|"));

/** A caller checked against something other than their own id. */
const ADMIN_CHECK_RE =
  /\b(?:is_?[Aa]dmin|isAdmin|role\s*===?\s*["'\x60](?:admin|owner|staff)|requireAdmin|assertAdmin|ADMIN_EMAILS|hasPermission|can\s*\(|ability\s*\.|authorize\s*\()/;

/**
 * A refund or cancellation nothing limits to its owner.
 *
 * The bug: POST /api/refund with someone else's order id and the server
 * refunds it, or cancels their subscription. It is the payment-shaped case of
 * the same omission tenant-isolation.ts looks for on reads, and it is worse on
 * a write — a leaked read is embarrassing, a refund issued to the wrong person
 * moves money.
 *
 * `likely`, always. The evidence is the ABSENCE of a check, the check may sit
 * in middleware this never reads, and an admin-only refund console is a
 * legitimate design. Reported anyway, because the question "who is allowed to
 * call this" has to be asked out loud about a refund endpoint.
 */
function refundWithoutOwnershipCheck(
  path: string,
  content: string,
  source: ts.SourceFile | null,
): PaymentFinding[] {
  const match = REFUND_CALL_RE.exec(content);
  if (match === null) return [];
  if (!RECEIVES_REQUEST_RE.test(content)) return [];
  if (OWNER_SCOPE_RE.test(content)) return [];
  if (ADMIN_CHECK_RE.test(content)) return [];

  const line = source === null
    ? content.slice(0, match.index).split("\n").length
    : source.getLineAndCharacterOfPosition(match.index).line + 1;

  return [{
    kind: "refund-without-ownership-check",
    path,
    line,
    confidence: "likely",
    detail:
      `this handler refunds or cancels a payment (\`${match[0].trim()}\`) and contains neither a ` +
      `check that the caller owns what is being refunded nor an admin check. If the id comes ` +
      `from the request, anyone can post someone else's and the money or the access moves. ` +
      `Load the order or subscription scoped to the caller — look it up WITH the owner ` +
      `condition rather than looking it up and then comparing — or gate the route to an admin. ` +
      `If the check lives in middleware this file cannot see, say so rather than leaving it ` +
      `unanswered: a refund route is one worth stating out loud.`,
  }];
}

const SEVERITY: Record<PaymentKind, number> = {
  "amount-from-client": 0,
  "paid-state-from-client": 1,
  "webhook-no-signature-check": 2,
  "refund-without-ownership-check": 3,
  "webhook-not-idempotent": 4,
  "webhook-body-already-parsed": 5,
};

const MAX_PER_KIND = 5;

export function findPaymentGaps(files: Record<string, string>): PaymentFinding[] {
  const found: PaymentFinding[] = [];

  for (const [path, content] of Object.entries(files)) {
    if (PY_RE.test(path)) {
      if (PY_TEST_RE.test(path)) continue;
      found.push(...pyWebhookFindings(path, content));
      continue;
    }
    if (!TS_LIKE_RE.test(path) || TEST_RE.test(path)) continue;
    const source = parse(path, content);
    if (source === null) continue;
    found.push(...amountFromClient(path, source));
    found.push(...paidStateFromClient(path, source));
    found.push(...webhookFindings(path, content, source));
    found.push(...refundWithoutOwnershipCheck(path, content, source));
  }

  const perKind = new Map<PaymentKind, number>();
  const kept: PaymentFinding[] = [];
  for (const finding of found.sort((a, b) =>
    SEVERITY[a.kind] - SEVERITY[b.kind] || a.path.localeCompare(b.path) || a.line - b.line,
  )) {
    const count = (perKind.get(finding.kind) ?? 0) + 1;
    perKind.set(finding.kind, count);
    if (count <= MAX_PER_KIND) kept.push(finding);
  }
  return kept;
}

export function tallyPaymentGaps(findings: readonly PaymentFinding[]): Record<string, number> {
  const tally: Record<string, number> = {};
  for (const finding of findings) tally[finding.kind] = (tally[finding.kind] ?? 0) + 1;
  return tally;
}

/**
 * A clean result names the four things that were checked AND what was not,
 * because "no payment findings" on a project with a checkout flow would
 * otherwise read as "the payment flow is fine". It is not that. Nothing here
 * sends a request to a provider, so nothing here has confirmed that a real
 * charge behaves as the code says it will.
 */
export function formatPaymentGaps(findings: readonly PaymentFinding[]): string {
  const limits =
    "Checked by reading the code only: where the charged amount comes from, whether webhook " +
    "signatures are verified, whether the same event delivered twice is handled once, and " +
    "whether the signature is computed over the raw body. NOT checked: nothing here calls a " +
    "payment provider, so no real charge, refund or webhook delivery has been exercised — the " +
    "end-to-end behaviour of this flow is UNVERIFIED and needs a run against the provider's " +
    "test mode.";
  if (findings.length === 0) return `No payment findings. ${limits}`;
  const lines = [
    `Payment findings (${findings.length}) — each of these is silent: the happy path works and ` +
    `the loss shows up in the ledger.`,
    "",
  ];
  for (const finding of findings) {
    lines.push(`- [${finding.confidence}] ${finding.kind} — ${finding.path}:${finding.line}`);
    lines.push(`  ${finding.detail}`);
  }
  lines.push("", limits);
  return lines.join("\n");
}
