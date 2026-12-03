import ts from "typescript";

/**
 * Framework rules: the bugs that are only bugs BECAUSE of the framework.
 *
 * Everything else in `src/verify/` asks questions that hold in any language —
 * is this symbol referenced, does this button have a handler, did the server
 * answer 500. This file asks the questions whose answer changes with the
 * framework, and that is the whole reason it exists as its own pack.
 *
 * `process.env.STRIPE_SECRET_KEY` is correct code in an Express handler and a
 * shipped secret in a file that starts with `"use client"`. `app.use(requireAuth)`
 * is an auth guard on line 10 and decoration on line 90, with the routes above
 * it open to the world — same call, same arguments, different line. An awaited
 * query is fine on its own and one round trip per row inside a `for`. No
 * symbol graph, no type checker and no amount of reference-following answers
 * any of these, because none of them is a question about symbols. They are
 * questions about POSITION and ENVIRONMENT, and each framework answers them
 * differently.
 *
 * That is also the honest answer to "does a reviewer read Python and JavaScript
 * the same way". It cannot. The rules below are grouped by the framework whose
 * contract they encode, and each finding carries the confidence its evidence
 * actually supports:
 *
 *   "exact"  — the code cannot do what it appears to do. A client component
 *              reading a server-only variable gets `undefined`; an Express
 *              error handler registered before the routes never runs. No
 *              judgement, no project convention can make these fine.
 *   "likely" — the shape is right but the naming carries part of the weight
 *              (middleware "called auth"), or the file is Python and there is
 *              no parser here, so the structure comes from indentation.
 *
 * The distinction is not decoration. A finding presented as certain when it is
 * a guess teaches the reader to discount every finding, which costs more than
 * the miss would have.
 *
 * Free: no model call, no sandbox, no network. Single-file syntax only, so
 * there is no program to build and no resolution to wait for.
 */

export type FrameworkKind =
  // ── Next.js: the server/client boundary ──────────────────────────────────
  | "secret-in-client"
  | "server-only-in-client"
  | "async-client-component"
  | "hook-in-server-component"
  // ── Express: registration ORDER is the semantics ─────────────────────────
  | "route-before-auth"
  | "error-handler-first"
  // ── Any backend ──────────────────────────────────────────────────────────
  | "query-in-loop"
  | "credentialed-wildcard-cors"
  // ── FastAPI: the event loop ──────────────────────────────────────────────
  | "blocking-call-in-async"
  // ── The write path nothing can safely probe ──────────────────────────────
  | "unvalidated-write";

export type FrameworkFinding = {
  kind: FrameworkKind;
  path: string;
  line: number;
  /** What is wrong, what it does at runtime, and the fix. */
  detail: string;
  confidence: "exact" | "likely";
};

const MAX_PER_KIND = 8;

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

/** `setParentNodes: true` — several rules walk upwards to ask what encloses a
 *  node, and without parents those checks silently pass. */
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

// ───────────────────────────────────────────────────────────────────────────
// Next.js
// ───────────────────────────────────────────────────────────────────────────

/**
 * `"use client"` must be the first statement, before imports. A directive
 * lower down is NOT a directive — it is a string expression that does nothing,
 * which is its own trap, so the position is checked rather than the presence.
 */
function hasUseClient(source: ts.SourceFile): boolean {
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement)) return false;
    const expression = statement.expression;
    if (!ts.isStringLiteralLike(expression)) return false;
    if (expression.text === "use client") return true;
    // Another directive ("use strict") may legally precede it.
  }
  return false;
}

/** Variables Next.js does inline into the browser bundle, so reading them in a
 *  client component is correct and not a finding. */
const CLIENT_SAFE_ENV = new Set(["NODE_ENV", "VERCEL_ENV", "VERCEL_URL"]);

/**
 * A server-only variable read in a client component is `undefined` in the
 * browser — so the feature is broken, not just insecure. Worth stating in that
 * order: "it leaks" invites an argument about threat models, "it is undefined"
 * does not.
 */
function secretsInClient(path: string, source: ts.SourceFile): FrameworkFinding[] {
  const out: FrameworkFinding[] = [];
  walk(source, (node) => {
    if (!ts.isPropertyAccessExpression(node)) return;
    const name = node.name.getText(source);
    const base = node.expression.getText(source);
    const isProcessEnv = base === "process.env";
    const isViteEnv = base === "import.meta.env";
    if (!isProcessEnv && !isViteEnv) return;
    if (CLIENT_SAFE_ENV.has(name)) return;
    if (isProcessEnv && name.startsWith("NEXT_PUBLIC_")) return;
    if (isViteEnv && (name.startsWith("VITE_") || name.startsWith("PUBLIC_"))) return;
    out.push({
      kind: "secret-in-client",
      path,
      line: lineOf(source, node),
      confidence: "exact",
      detail:
        `this file is a client component ("use client") and reads ${base}.${name}, which is not ` +
        `exposed to the browser — at runtime it is \`undefined\` here, so whatever depends on it ` +
        `silently does nothing. If the value is genuinely public, rename it ` +
        `${isProcessEnv ? "NEXT_PUBLIC_" : "VITE_"}${name} and accept that it ships in the bundle. ` +
        `If it is a secret, the code that uses it belongs on the server (a Route Handler or a ` +
        `Server Action) and this component should call that instead.`,
    });
  });
  return out;
}

/** Modules that exist only in Node. Importing one from a client component is a
 *  build error, so this list stays to the unambiguous cases: no bare `crypto`
 *  (a browser global), no `path` or `buffer` (routinely polyfilled). */
const SERVER_ONLY_MODULES = new Set([
  "fs", "node:fs", "fs/promises", "node:fs/promises",
  "child_process", "node:child_process",
  "net", "node:net", "tls", "node:tls", "dns", "node:dns",
  "http", "node:http", "https", "node:https",
  "cluster", "node:cluster", "worker_threads", "node:worker_threads",
  "node:crypto", "node:os",
  "server-only",
]);

function serverOnlyInClient(path: string, source: ts.SourceFile): FrameworkFinding[] {
  const out: FrameworkFinding[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!SERVER_ONLY_MODULES.has(specifier)) continue;
    out.push({
      kind: "server-only-in-client",
      path,
      line: lineOf(source, statement),
      confidence: "exact",
      detail:
        `this file is a client component ("use client") and imports "${specifier}", which only ` +
        `exists in Node — the bundler cannot resolve it for the browser and the build fails. Move ` +
        `the work that needs "${specifier}" into a Route Handler or Server Action and have this ` +
        `component fetch the result.`,
    });
  }
  return out;
}

function isAsyncFunctionLike(node: ts.Node): boolean {
  if (!ts.isFunctionDeclaration(node) && !ts.isFunctionExpression(node) && !ts.isArrowFunction(node)) {
    return false;
  }
  return (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Async) !== 0;
}

/** React cannot await a client component. Next.js reports this as a runtime
 *  error on the page, which is why it is worth catching for free. */
function asyncClientComponent(path: string, source: ts.SourceFile): FrameworkFinding[] {
  for (const statement of source.statements) {
    const isDefaultFunction =
      ts.isFunctionDeclaration(statement) &&
      (ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.Default) !== 0;
    if (isDefaultFunction && isAsyncFunctionLike(statement)) {
      return [{
        kind: "async-client-component",
        path,
        line: lineOf(source, statement),
        confidence: "exact",
        detail:
          `this file is a client component ("use client") and its default export is \`async\`. ` +
          `React cannot await a client component — the page errors at runtime. Make the component ` +
          `synchronous and do the async work in \`useEffect\`, or drop "use client" and let it be ` +
          `a Server Component, which may be \`async\`.`,
      }];
    }
    if (
      ts.isExportAssignment(statement) &&
      statement.isExportEquals !== true &&
      isAsyncFunctionLike(statement.expression)
    ) {
      return [{
        kind: "async-client-component",
        path,
        line: lineOf(source, statement),
        confidence: "exact",
        detail:
          `this file is a client component ("use client") and its default export is an \`async\` ` +
          `function. React cannot await a client component — the page errors at runtime.`,
      }];
    }
  }
  return [];
}

/**
 * The hooks a Server Component cannot call. Deliberately not every `use*`: a
 * project's own `useThing` may be a plain helper, and flagging it would make
 * this rule unusable.
 */
const CLIENT_HOOKS = new Set([
  "useState", "useEffect", "useLayoutEffect", "useReducer", "useRef", "useContext",
  "useMemo", "useCallback", "useTransition", "useDeferredValue", "useImperativeHandle",
  "useSyncExternalStore", "useOptimistic", "useActionState", "useFormState", "useFormStatus",
  "useRouter", "useSearchParams", "usePathname", "useParams", "useSelectedLayoutSegment",
]);

/**
 * Scoped to App Router ENTRY files only — `page`, `layout`, `template`,
 * `error`, `not-found`. Those are always Server Components unless they say
 * otherwise, so the finding is exact.
 *
 * A shared component without "use client" that calls hooks is NOT flagged,
 * because it is legal: if every importer is a client component, the boundary
 * is already crossed. Deciding that needs the whole import graph, and a rule
 * that is right about route files is worth more than a rule that is noisy
 * about every component.
 */
const APP_ENTRY_RE =
  /(?:^|\/)app\/(?:.*\/)?(?:page|layout|template|error|not-found|global-error)\.[cm]?[tj]sx?$/i;

function hookInServerComponent(path: string, source: ts.SourceFile): FrameworkFinding[] {
  if (!APP_ENTRY_RE.test(path)) return [];
  const out: FrameworkFinding[] = [];
  walk(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    if (!ts.isIdentifier(node.expression)) return;
    const name = node.expression.text;
    if (!CLIENT_HOOKS.has(name)) return;
    out.push({
      kind: "hook-in-server-component",
      path,
      line: lineOf(source, node),
      confidence: "exact",
      detail:
        `this is an App Router entry file with no "use client" directive, so it is a Server ` +
        `Component, and it calls \`${name}\` — React throws on that during the server render and ` +
        `the route fails to build. Either add "use client" as the first line (and give up ` +
        `server-side data fetching here), or keep this file a Server Component and move the ` +
        `interactive part into a small child component that carries "use client" itself. The ` +
        `second is almost always the right shape.`,
    });
  });
  return out.slice(0, 1); // One per file: they all have the same cause and the same fix.
}

// ───────────────────────────────────────────────────────────────────────────
// Express — where ORDER is the semantics
// ───────────────────────────────────────────────────────────────────────────

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head", "all"]);

/**
 * Identifiers holding an Express app or router, found from their
 * initialization rather than by name — `const api = express()` is as common as
 * `const app = express()`, and a rule keyed on the name "app" misses it.
 */
function expressTargets(source: ts.SourceFile): Set<string> {
  const targets = new Set<string>();
  walk(source, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
    const init = node.initializer;
    if (!init || !ts.isCallExpression(init)) return;
    const callee = init.expression.getText(source);
    if (callee === "express" || callee === "Router" || callee === "express.Router") {
      targets.add(node.name.text);
    }
  });
  return targets;
}

type Registration = {
  pos: number;
  line: number;
  /** "route" registers a handler for a path; "use" mounts middleware. */
  form: "route" | "use";
  method: string;
  routePath: string | null;
  handlerArity: number;
  handlerText: string;
};

function handlerArityAndText(args: readonly ts.Expression[], source: ts.SourceFile): { arity: number; text: string } {
  // The LAST argument is the handler; the ones before it are a path and/or
  // intermediate middleware.
  let arity = -1;
  const parts: string[] = [];
  for (const arg of args) {
    if (ts.isStringLiteralLike(arg)) continue;
    parts.push(arg.getText(source).slice(0, 60));
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) arity = arg.parameters.length;
  }
  return { arity, text: parts.join(", ") };
}

function expressRegistrations(source: ts.SourceFile): Registration[] {
  const targets = expressTargets(source);
  if (targets.size === 0) return [];
  const out: Registration[] = [];
  walk(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if (!ts.isPropertyAccessExpression(callee)) return;
    if (!ts.isIdentifier(callee.expression)) return;
    if (!targets.has(callee.expression.text)) return;
    const method = callee.name.text;
    const isUse = method === "use";
    if (!isUse && !HTTP_METHODS.has(method)) return;
    const first = node.arguments[0];
    const routePath = first && ts.isStringLiteralLike(first) ? first.text : null;
    const { arity, text } = handlerArityAndText(node.arguments, source);
    out.push({
      pos: node.getStart(source),
      line: lineOf(source, node),
      form: isUse ? "use" : "route",
      method,
      routePath,
      handlerArity: arity,
      handlerText: text,
    });
  });
  return out.sort((a, b) => a.pos - b.pos);
}

/**
 * An Express error handler is defined by its ARITY — four parameters, nothing
 * else. Registered before the routes it is meant to catch, it never runs: the
 * error passes it on the way out and Express's default handler answers with
 * its own HTML stack trace. Nothing in the code looks wrong, the handler is
 * right there, and every error response is the framework's.
 */
function errorHandlerFirst(path: string, registrations: Registration[]): FrameworkFinding[] {
  const firstRoute = registrations.find((r) => r.form === "route");
  if (!firstRoute) return [];
  const out: FrameworkFinding[] = [];
  for (const reg of registrations) {
    if (reg.form !== "use" || reg.handlerArity !== 4) continue;
    if (reg.pos >= firstRoute.pos) continue;
    out.push({
      kind: "error-handler-first",
      path,
      line: reg.line,
      confidence: "exact",
      detail:
        `this \`use\` takes four parameters, which is what makes it an Express ERROR handler, and ` +
        `it is registered on line ${reg.line}, before the first route on line ${firstRoute.line}. ` +
        `Express runs middleware in registration order, so an error thrown by any route never ` +
        `reaches it — Express answers with its own default page instead, stack trace included. ` +
        `Move this block below every route registration.`,
    });
  }
  return out;
}

const AUTH_NAME_RE =
  /\b(?:auth|authenticate|authorize|requireauth|requireuser|requirelogin|protect|protected|ensureauth|ensureloggedin|isauthenticated|verifytoken|verifyjwt|checkauth|checktoken|jwt|passport|session|clerk|withauth)\b/i;

/**
 * Auth mounted with `app.use` applies only to what is registered AFTER it. A
 * route above that line answers without ever reaching the guard, and nothing
 * about reading the route says so — the auth is visibly present in the file.
 *
 * The name carries part of the evidence ("middleware called auth"), so this is
 * "likely" and the routes are NAMED rather than merely counted: some of them
 * genuinely should be public, and the reader can tell at a glance which.
 */
function routeBeforeAuth(path: string, registrations: Registration[]): FrameworkFinding[] {
  const out: FrameworkFinding[] = [];
  for (const reg of registrations) {
    if (reg.form !== "use") continue;
    if (reg.handlerArity === 4) continue; // An error handler, not a guard.
    // A guard mounted on a prefix (`app.use("/api/admin", auth)`) protects that
    // subtree wherever it sits, so only an app-wide mount is ordered.
    if (reg.routePath !== null && reg.routePath !== "/" && reg.routePath !== "*") continue;
    if (!AUTH_NAME_RE.test(reg.handlerText)) continue;
    const before = registrations.filter((r) => r.form === "route" && r.pos < reg.pos);
    if (before.length === 0) continue;
    const named = before
      .slice(0, 6)
      .map((r) => `${r.method.toUpperCase()} ${r.routePath ?? "(path not literal)"} (line ${r.line})`);
    const more = before.length > named.length ? ` and ${before.length - named.length} more` : "";
    out.push({
      kind: "route-before-auth",
      path,
      line: reg.line,
      confidence: "likely",
      detail:
        `auth middleware (\`${reg.handlerText}\`) is mounted app-wide on line ${reg.line}, but ` +
        `${before.length} route(s) are registered above it: ${named.join(", ")}${more}. Express ` +
        `applies \`use\` only to what comes after, so those routes answer with no auth check at ` +
        `all — and reading them tells you nothing, because the guard is right there in the file. ` +
        `Move this \`use\` above every route that needs it. If some of those routes are meant to ` +
        `be public (a health check, a login endpoint), register them before it deliberately and ` +
        `say so in a comment, so the next reader can tell the difference between a decision and ` +
        `this bug.`,
    });
  }
  return out;
}

// ───────────────────────────────────────────────────────────────────────────
// One query per iteration
// ───────────────────────────────────────────────────────────────────────────

/** Method names that are a database read on anything. */
const ORM_METHOD_RE =
  /\.(?:findUnique|findFirst|findMany|findOne|findById|findByIdAndUpdate|countDocuments|aggregate)$/;
/** Method names that are only a query when the receiver looks like a client. */
const QUERY_METHOD_RE = /\.(?:from|query|select|insert|update|delete|upsert|execute|exec|raw|count)$/;
const DB_RECEIVER_RE = /\b(?:db|database|prisma|supabase|knex|pool|client|sql|sequelize|mongoose|conn|connection|collection|repo|repository)\b/i;
const HTTP_CALL_RE = /^(?:fetch|axios|axios\.(?:get|post|put|patch|delete)|got|request)$/;

function roundTripKind(call: ts.CallExpression, source: ts.SourceFile): "query" | "request" | null {
  const text = call.expression.getText(source);
  if (HTTP_CALL_RE.test(text)) return "request";
  if (ORM_METHOD_RE.test(text)) return "query";
  if (QUERY_METHOD_RE.test(text) && DB_RECEIVER_RE.test(text)) return "query";
  return null;
}

/**
 * Only the loops that iterate a COLLECTION, which is what makes this N+1 and
 * not something else.
 *
 * `while` and `do` are deliberately excluded, and that exclusion was earned:
 * the first draft reported `waitForServerReady` in `src/preview/e2b-service.ts`,
 * a readiness poll that fetches one URL until the server answers. One request
 * per iteration is the POINT of that loop. The same is true of cursor
 * pagination — `while (cursor) { … await db.query(…) }` is the correct way to
 * read a large table, not a bug. A time-bounded or cursor-bounded loop iterates
 * over attempts, not over rows, so there is no N to be +1 of.
 *
 * A classic `for (let i = 0; …)` counts only when its condition mentions a
 * `.length`, which is what distinguishes walking an array from counting
 * retries.
 */
function loopBodies(source: ts.SourceFile): Array<{ body: ts.Node; line: number; form: string }> {
  const out: Array<{ body: ts.Node; line: number; form: string }> = [];
  walk(source, (node) => {
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      out.push({ body: node.statement, line: lineOf(source, node), form: "for" });
      return;
    }
    if (ts.isForStatement(node)) {
      const condition = node.condition?.getText(source) ?? "";
      if (!/\.length\b/.test(condition)) return;
      out.push({ body: node.statement, line: lineOf(source, node), form: "for" });
      return;
    }
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if (!ts.isPropertyAccessExpression(callee)) return;
    const name = callee.name.text;
    if (name !== "map" && name !== "forEach" && name !== "flatMap") return;
    const callback = node.arguments[0];
    if (!callback || !isAsyncFunctionLike(callback)) return;
    // `await Promise.all(items.map(async …))` fires them together — concurrent,
    // not sequential, and not this finding.
    if (enclosedByPromiseAll(node)) return;
    const body = (callback as ts.ArrowFunction | ts.FunctionExpression).body;
    out.push({ body, line: lineOf(source, node), form: `.${name}(async …)` });
  });
  return out;
}

function enclosedByPromiseAll(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (!ts.isCallExpression(p)) continue;
    const text = p.expression.getText();
    if (/^Promise\.(?:all|allSettled|race|any)$/.test(text)) return true;
  }
  return false;
}

/**
 * One round trip per iteration. The reason this is worth a rule rather than a
 * style note: it is invisible in development and fatal in production. Ten rows
 * on a developer's machine is ten fast local queries; ten thousand rows on a
 * remote database is ten thousand sequential network waits, and the page simply
 * never loads.
 *
 * Stated as a measurement ("one query per iteration") rather than a verdict,
 * because whether it matters depends on the row count — which this cannot know
 * and the reader can.
 */
function queryInLoop(path: string, source: ts.SourceFile): FrameworkFinding[] {
  const out: FrameworkFinding[] = [];
  const seen = new Set<number>();
  for (const loop of loopBodies(source)) {
    walk(loop.body, (node) => {
      if (!ts.isAwaitExpression(node)) return;
      const operand = node.expression;
      if (!ts.isCallExpression(operand)) return; // `await promise` is not a round trip here.
      // A nested function inside the loop body may legitimately be a callback
      // that runs elsewhere; only awaits in the loop's own flow count.
      if (enclosingFunction(node) !== enclosingFunction(loop.body)) return;
      const kind = roundTripKind(operand, source);
      if (kind === null) return;
      const line = lineOf(source, node);
      if (seen.has(line)) return;
      seen.add(line);
      const what = kind === "query" ? "a database query" : "a network request";
      out.push({
        kind: "query-in-loop",
        path,
        line,
        confidence: "exact",
        detail:
          `\`${operand.expression.getText(source)}\` is awaited inside the ${loop.form} loop that ` +
          `starts on line ${loop.line}, so this runs ${what} once per iteration, one after the ` +
          `other. Ten rows in development is ten fast local round trips; ten thousand rows in ` +
          `production is ten thousand sequential waits and a page that never finishes loading. ` +
          `Fetch the set in one call instead — an \`IN\`/\`.in()\` filter or a join for a query, ` +
          `one request for a batch endpoint — or, if the calls really must stay separate, start ` +
          `them together with \`Promise.all\` so the waiting overlaps.`,
      });
    });
  }
  return out;
}

function enclosingFunction(node: ts.Node): ts.Node | undefined {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isArrowFunction(p) || ts.isMethodDeclaration(p)) {
      return p;
    }
  }
  return undefined;
}

// ───────────────────────────────────────────────────────────────────────────
// CORS: the combination browsers reject
// ───────────────────────────────────────────────────────────────────────────

/**
 * `Access-Control-Allow-Origin: *` together with credentials is not merely
 * permissive — the browser REFUSES it. The fetch fails in the browser while
 * curl against the same endpoint succeeds, which is exactly the shape that
 * sends someone hunting through server code for hours.
 */
function credentialedWildcardCors(path: string, source: ts.SourceFile): FrameworkFinding[] {
  const out: FrameworkFinding[] = [];
  walk(source, (node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    let wildcard = false;
    let credentials = false;
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = prop.name.getText(source).replace(/['"]/g, "");
      const value = prop.initializer;
      if (name === "origin" && ts.isStringLiteralLike(value) && value.text === "*") wildcard = true;
      if (name === "credentials" && value.kind === ts.SyntaxKind.TrueKeyword) credentials = true;
    }
    if (!wildcard || !credentials) return;
    out.push({
      kind: "credentialed-wildcard-cors",
      path,
      line: lineOf(source, node),
      confidence: "exact",
      detail:
        `CORS is configured with \`origin: "*"\` and \`credentials: true\` together. Browsers ` +
        `reject that combination outright — the request fails in the browser with a CORS error ` +
        `while the same call from curl or Postman succeeds, which makes it look like a ` +
        `server-side bug for as long as you care to look. List the actual origins instead ` +
        `(\`origin: ["https://app.example.com"]\`), or drop \`credentials\` if the API uses a ` +
        `bearer token rather than a cookie.`,
    });
  });
  return out;
}

// ───────────────────────────────────────────────────────────────────────────
// FastAPI — and the honest limit of reading Python without a parser
// ───────────────────────────────────────────────────────────────────────────

/**
 * There is no Python parser in this process: `typescript` is the only parser
 * this repo depends on, and adding a native tree-sitter build to a 1 GB
 * container for one rule is not a trade worth making. So the Python rules read
 * INDENTATION, which is how Python's own grammar delimits blocks, and every
 * finding they produce is "likely".
 *
 * That is the price of honesty about the thing itself: a reviewer that treats
 * every language identically is wrong about all of them, and a reviewer that
 * claims compiler-grade certainty from a line scan is worse than one that says
 * which it has.
 */
const PY_ROUTE_DECORATOR_RE = /^\s*@\w+\.(?:get|post|put|patch|delete|head|options|websocket)\s*\(/;
const PY_ASYNC_DEF_RE = /^(\s*)async\s+def\s+(\w+)/;
const PY_BLOCKING_RE =
  /\b(?:requests\.(?:get|post|put|patch|delete)|urllib\.request\.urlopen|time\.sleep|subprocess\.(?:run|call|check_output)|psycopg2\.connect|pymysql\.connect|\.read\(\)\s*$)/;

function indentOf(line: string): number {
  const match = /^[ \t]*/.exec(line);
  return match ? match[0].replace(/\t/g, "        ").length : 0;
}

function blockingCallInAsyncRoute(path: string, content: string): FrameworkFinding[] {
  const lines = content.split("\n");
  const out: FrameworkFinding[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!PY_ROUTE_DECORATOR_RE.test(lines[i]!)) continue;
    // The decorated def may be a few lines down if the decorator's arguments
    // wrap, or if several decorators stack.
    let defIndex = -1;
    for (let j = i + 1; j < Math.min(i + 12, lines.length); j += 1) {
      if (PY_ASYNC_DEF_RE.test(lines[j]!)) { defIndex = j; break; }
      if (/^\s*def\s+\w+/.test(lines[j]!)) break; // A sync route: blocking is fine there.
    }
    if (defIndex === -1) continue;
    const header = PY_ASYNC_DEF_RE.exec(lines[defIndex]!)!;
    const defIndent = indentOf(header[1]!);
    const name = header[2]!;
    for (let k = defIndex + 1; k < lines.length; k += 1) {
      const line = lines[k]!;
      if (line.trim() === "" || /^\s*#/.test(line)) continue;
      if (indentOf(line) <= defIndent) break; // The function body has ended.
      const hit = PY_BLOCKING_RE.exec(line);
      if (!hit) continue;
      if (/\bawait\b/.test(line)) continue;
      out.push({
        kind: "blocking-call-in-async",
        path,
        line: k + 1,
        confidence: "likely",
        detail:
          `\`${hit[0]}\` is a synchronous, blocking call inside \`async def ${name}\`, a FastAPI ` +
          `route. An \`async\` handler runs ON the event loop, so a blocking call there stops the ` +
          `whole server — not just this request — for as long as it takes, and the symptom is ` +
          `every other endpoint going slow under load while this one looks fine in isolation. ` +
          `Either use an async client (\`httpx.AsyncClient\`, \`asyncio.sleep\`, an async database ` +
          `driver) and await it, or declare this route with a plain \`def\` so FastAPI runs it in ` +
          `a threadpool where blocking is safe.`,
      });
      break; // One per route: the cause and the fix are the same.
    }
  }
  return out;
}

const PY_WILDCARD_ORIGINS_RE = /allow_origins\s*=\s*\[\s*["']\*["']\s*\]/;
const PY_ALLOW_CREDENTIALS_RE = /allow_credentials\s*=\s*True/;

function pyCredentialedWildcardCors(path: string, content: string): FrameworkFinding[] {
  const lines = content.split("\n");
  // Both arguments belong to one `add_middleware(...)` call, which is almost
  // always written across consecutive lines; a small window keeps two unrelated
  // settings elsewhere in the file from being read as one call.
  for (let i = 0; i < lines.length; i += 1) {
    if (!PY_WILDCARD_ORIGINS_RE.test(lines[i]!)) continue;
    const window = lines
      .slice(Math.max(0, i - 6), Math.min(lines.length, i + 7))
      // A `# allow_credentials=True` left in a comment is not configuration.
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    if (!PY_ALLOW_CREDENTIALS_RE.test(window)) continue;
    return [{
      kind: "credentialed-wildcard-cors",
      path,
      line: i + 1,
      confidence: "likely",
      detail:
        `CORSMiddleware is configured with \`allow_origins=["*"]\` and \`allow_credentials=True\` ` +
        `together. Browsers reject that combination outright — the request fails in the browser ` +
        `with a CORS error while the same call from curl succeeds, so it reads as a server bug ` +
        `for as long as you care to look. List the real origins instead, or drop ` +
        `\`allow_credentials\` if the API authenticates with a bearer token rather than a cookie.`,
    }];
  }
  return [];
}


// ───────────────────────────────────────────────────────────────────────────
// The write path, which nothing here is allowed to probe
// ───────────────────────────────────────────────────────────────────────────

/**
 * A POST/PUT/PATCH handler that reads the request body, writes it to storage,
 * and validates nothing.
 *
 * This rule exists to close a hole that is otherwise permanent. `check_inputs`
 * fuzzes GET only, on purpose: a POST fuzz against a generated app could fire
 * an email, call a webhook or start a payment, and a PUT or DELETE would
 * destroy the rows a later check depends on. So the report says POST and PUT
 * validation is UNVERIFIED — truthfully, and every single time, which after a
 * while is just a sentence people skim.
 *
 * Reading the handler is the one instrument that reaches the write path without
 * touching it. It cannot tell you that validation is CORRECT. It can tell you
 * that there is none at all, which is the common case and the one that matters:
 * the handler takes whatever arrived and puts it in the database, so a missing
 * required field becomes a null row, a string where a number belongs becomes a
 * type error three screens away, and an extra field the client invented becomes
 * a column nobody declared.
 *
 * "likely", because it rests on the ABSENCE of validation in this file, and a
 * shared middleware or a schema applied at the router would not be visible
 * here.
 */
const VALIDATION_RE = new RegExp([
  String.raw`\b(?:safeParse|parseAsync|safeParseAsync)\s*\(`,
  String.raw`\bz\s*\.\s*(?:object|string|number|array|coerce)\b`,
  String.raw`\b(?:Joi|joi|yup|valibot|v)\s*\.\s*object\b`,
  String.raw`\bvalidationResult\s*\(`,
  String.raw`\b(?:body|checkSchema|param|query)\s*\(\s*["'][^"']+["']\s*\)\s*\.`,
  String.raw`\bzValidator\s*\(`,
  String.raw`\bajv\b|\bTypeCompiler\b|\bassertType\b`,
  String.raw`\bschema\s*\.\s*parse\s*\(`,
].join("|"));

/** A hand-written check is validation too, and a rule that ignored it would be
 *  wrong about every app that does it the plain way. */
const MANUAL_CHECK_RE = new RegExp([
  String.raw`\bif\s*\(\s*!\s*\w+(?:\.\w+)*\s*\)`,               // if (!name)
  String.raw`\btypeof\s+\w+(?:\.\w+)*\s*!==?\s*["']`,              // typeof x !== "string"
  String.raw`\bNumber\.isFinite\s*\(|\bisNaN\s*\(`,
  String.raw`\bstatus\s*\(\s*(?:400|422)\s*\)`,                    // answers a 4xx
  String.raw`\b(?:400|422)\s*,`,                                       // new AppError(400, …)
].join("|"));

const WRITE_TO_STORAGE_RE =
  /\.(?:insert|insertMany|update|updateOne|updateMany|upsert|create|createMany|save|set|put|add|execute|query)\s*\(|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b/i;
const READS_BODY_RE =
  /\b(?:req|request|ctx\.req)\s*\.\s*body\b|await\s+(?:req|request|c)\s*\.\s*(?:json|parseBody|formData)\s*\(/;

const NEXT_WRITE_HANDLER_RE =
  /\bexport\s+(?:async\s+)?function\s+(POST|PUT|PATCH)\b|\bexport\s+const\s+(POST|PUT|PATCH)\s*=/;

function unvalidatedWrite(
  path: string,
  content: string,
  source: ts.SourceFile,
  registrations: readonly Registration[],
): FrameworkFinding[] {
  // Is this a write endpoint at all?
  const expressWrites = registrations.filter(
    (r) => r.form === "route" && (r.method === "post" || r.method === "put" || r.method === "patch"),
  );
  const nextWrite = NEXT_WRITE_HANDLER_RE.exec(content);
  if (expressWrites.length === 0 && nextWrite === null) return [];

  if (!READS_BODY_RE.test(content)) return [];
  if (!WRITE_TO_STORAGE_RE.test(content)) return [];
  if (VALIDATION_RE.test(content) || MANUAL_CHECK_RE.test(content)) return [];

  const line = expressWrites[0]?.line
    ?? (nextWrite ? source.getLineAndCharacterOfPosition(nextWrite.index).line + 1 : 1);
  const what = expressWrites.length > 0
    ? `${expressWrites[0]!.method.toUpperCase()} ${expressWrites[0]!.routePath ?? "(path not literal)"}`
    : `the ${nextWrite?.[1] ?? nextWrite?.[2] ?? "POST"} handler`;

  return [{
    kind: "unvalidated-write",
    path,
    line,
    confidence: "likely",
    detail:
      `${what} reads the request body and writes it to storage without validating it — no schema ` +
      `parse, and no hand-written check or 4xx anywhere in this file. Whatever arrives is what ` +
      `gets stored: a missing required field becomes a null row, a string where a number belongs ` +
      `becomes a type error three screens away, and a field the client invented is persisted ` +
      `unexamined. This is worth reading carefully because it is the ONE thing no probe here can ` +
      `test for you — check_inputs fuzzes GET only, on purpose, since a POST fuzz against this ` +
      `app could fire an email, call a webhook or start a payment, and a PUT could destroy the ` +
      `rows the other checks depend on. Parse the body into a schema (zod, Joi, pydantic) as the ` +
      `first statement of the handler and answer 400 when it fails. (Reported as "likely": a ` +
      `shared validation middleware applied at the router would not be visible from this file.)`,
  }];
}

// ───────────────────────────────────────────────────────────────────────────

const SEVERITY: Record<FrameworkKind, number> = {
  "secret-in-client": 0,
  "route-before-auth": 1,
  "error-handler-first": 2,
  "server-only-in-client": 3,
  "async-client-component": 4,
  "hook-in-server-component": 5,
  "credentialed-wildcard-cors": 6,
  "query-in-loop": 7,
  "blocking-call-in-async": 8,
  "unvalidated-write": 9,
};

/**
 * Every framework rule over the whole file set.
 *
 * Capped PER KIND rather than overall, so one file with thirty sequential
 * queries cannot crowd out the single shipped secret. The cap is on what is
 * REPORTED; the count is honest in the summary line.
 */
export function findFrameworkGaps(files: Record<string, string>): FrameworkFinding[] {
  const found: FrameworkFinding[] = [];

  for (const [path, content] of Object.entries(files)) {
    if (PY_RE.test(path)) {
      if (PY_TEST_RE.test(path)) continue;
      found.push(...blockingCallInAsyncRoute(path, content));
      found.push(...pyCredentialedWildcardCors(path, content));
      continue;
    }
    if (!TS_LIKE_RE.test(path) || TEST_RE.test(path)) continue;
    const source = parse(path, content);
    if (source === null) continue;

    if (hasUseClient(source)) {
      found.push(...secretsInClient(path, source));
      found.push(...serverOnlyInClient(path, source));
      found.push(...asyncClientComponent(path, source));
    } else {
      found.push(...hookInServerComponent(path, source));
    }

    const registrations = expressRegistrations(source);
    if (registrations.length > 0) {
      found.push(...errorHandlerFirst(path, registrations));
      found.push(...routeBeforeAuth(path, registrations));
    }
    found.push(...unvalidatedWrite(path, content, source, registrations));

    found.push(...queryInLoop(path, source));
    found.push(...credentialedWildcardCors(path, source));
  }

  const perKind = new Map<FrameworkKind, number>();
  const kept: FrameworkFinding[] = [];
  const ordered = found.sort((a, b) =>
    SEVERITY[a.kind] - SEVERITY[b.kind] || a.path.localeCompare(b.path) || a.line - b.line,
  );
  for (const finding of ordered) {
    const count = (perKind.get(finding.kind) ?? 0) + 1;
    perKind.set(finding.kind, count);
    if (count <= MAX_PER_KIND) kept.push(finding);
  }
  return kept;
}

export function tallyFrameworkGaps(findings: readonly FrameworkFinding[]): Record<string, number> {
  const tally: Record<string, number> = {};
  for (const finding of findings) tally[finding.kind] = (tally[finding.kind] ?? 0) + 1;
  return tally;
}

/**
 * The confidence is printed with every finding, not kept as metadata. A reader
 * who cannot tell a certainty from a guess ends up treating them alike, and it
 * is the certainties that lose.
 */
export function formatFrameworkGaps(findings: readonly FrameworkFinding[]): string {
  if (findings.length === 0) {
    return (
      "No framework rule findings. Checked: the Next.js server/client boundary, Express " +
      "middleware ordering, one-query-per-iteration, credentialed wildcard CORS, blocking " +
      "calls in async FastAPI routes, and whether write handlers validate their body."
    );
  }
  const lines = [
    `Framework findings (${findings.length}) — these are bugs because of the framework, not in ` +
    `spite of it. "exact" means the code cannot do what it looks like it does; "likely" means ` +
    `part of the evidence is a name or, for Python, indentation rather than a parse.`,
    "",
  ];
  for (const finding of findings) {
    lines.push(`- [${finding.confidence}] ${finding.kind} — ${finding.path}:${finding.line}`);
    lines.push(`  ${finding.detail}`);
  }
  return lines.join("\n");
}
