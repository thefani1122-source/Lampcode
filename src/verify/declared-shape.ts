import ts from "typescript";
import { acquireProject } from "./ts-project.js";
import { mergeShapes, templatePath, type FieldShape, type Shape } from "./http-shape.js";

/**
 * What the FRONTEND has declared it expects back from each endpoint.
 *
 * This is the other half of the comparison that matters, and getting to it was
 * a correction. The obvious pairing — the backend's declared shape against the
 * observed one — is nearly worthless, because the observed shape IS the result
 * of running the declared code: the two cannot meaningfully disagree. The
 * disagreement that breaks apps is between what the CLIENT believes and what
 * the server sends, and that is what this reads.
 *
 * It is cheap to read because the prompt already insists on one shape for
 * every call (API_BASE_CONTRACT in prompt-builder.ts):
 *
 *     export async function getRiders(): Promise<Rider[]> {
 *       const r = await fetch(API_BASE + '/api/riders', { headers: await authHeaders() })
 *       return r.json()
 *     }
 *
 * So the client's expectation is DECLARED, as a return type, and does not have
 * to be inferred by chasing property accesses through components. `Rider` is an
 * interface in the same project, which the compiler can resolve exactly.
 *
 * Types are expanded SYNTACTICALLY — reading members off interface and type
 * alias declarations — while the compiler is used only to resolve which
 * declaration a name refers to. That combination is deliberate: ts-project.ts
 * runs with `noLib`, so there is no `Promise`, no `Array` and no `Date` to ask
 * the type checker about. Reading `Promise<T>`'s argument off the syntax works
 * without any of them.
 *
 * Anything it cannot expand — a Date, a Map, a type from a package — is
 * reported as unknown rather than guessed at, because this feeds a comparison
 * whose findings tell a model to change code.
 */

export interface DeclaredEndpoint {
  /** The wrapper function's name, so a finding can name it. */
  fn: string;
  /** From the fetch options, or GET when none is given. */
  method: string;
  /** Templated exactly as observed paths are, so the two can be matched. */
  path: string;
  /** The structure the client expects, or null when nothing could be concluded. */
  shape: Shape | null;
  /**
   * Where that structure came from.
   *
   * "annotation" is a CLAIM the client made about the response. "usage" is an
   * OBSERVATION of which fields the client's callers actually read off the
   * result, used when the wrapper has no return type — which is most of them,
   * because nothing requires one and a model rarely writes one. A usage shape
   * carries field NAMES only, never types, so it can produce a missing-field
   * finding and never a wrong-type one.
   *
   * Recorded rather than inferred from `shape`, because when a finding is
   * disputed the first question is which of the two it rests on.
   */
  shapeSource: "annotation" | "usage" | null;
  file: string;
}

/** How deep a type is expanded before it is called unknown. */
const MAX_TYPE_DEPTH = 6;
/** Members read off one object type. */
const MAX_MEMBERS = 40;

function scalar(...types: Array<"string" | "number" | "boolean" | "null">): Shape {
  return { kind: "scalar", types: [...new Set(types)].sort() };
}

const UNKNOWN: Shape = { kind: "scalar", types: [] };

/**
 * One object field. `present: 0` against `samples: 1` is how an OPTIONAL
 * declared field is encoded, which is the same representation the observed
 * side uses for "absent from some samples" — so formatShape prints `name?`
 * for both and the comparison can treat them alike.
 */
function field(shape: Shape, optional: boolean): { shape: Shape; present: number } {
  return { shape, present: optional ? 0 : 1 };
}

function objectFrom(
  members: readonly ts.TypeElement[],
  expand: (node: ts.TypeNode) => Shape,
): Shape {
  const fields: Record<string, { shape: Shape; present: number }> = {};
  let count = 0;
  for (const member of members) {
    if (count >= MAX_MEMBERS) break;
    if (!ts.isPropertySignature(member) || !member.name) continue;
    const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
      ? member.name.text
      : null;
    if (name === null) continue;
    fields[name] = field(
      member.type ? expand(member.type) : UNKNOWN,
      member.questionToken !== undefined,
    );
    count++;
  }
  return { kind: "object", samples: 1, fields };
}

function expandTypeNode(
  node: ts.TypeNode,
  checker: ts.TypeChecker,
  depth: number,
  seen: Set<string>,
): Shape {
  if (depth > MAX_TYPE_DEPTH) return UNKNOWN;
  const expand = (next: ts.TypeNode): Shape => expandTypeNode(next, checker, depth + 1, seen);

  switch (node.kind) {
    case ts.SyntaxKind.StringKeyword: return scalar("string");
    case ts.SyntaxKind.NumberKeyword: return scalar("number");
    case ts.SyntaxKind.BooleanKeyword: return scalar("boolean");
    case ts.SyntaxKind.NullKeyword: return scalar("null");
    // `undefined`, `void`, `any`, `unknown`, `never`: nothing is claimed about
    // the shape, so nothing should be compared against it.
    case ts.SyntaxKind.UndefinedKeyword:
    case ts.SyntaxKind.VoidKeyword:
    case ts.SyntaxKind.AnyKeyword:
    case ts.SyntaxKind.UnknownKeyword:
    case ts.SyntaxKind.NeverKeyword:
      return UNKNOWN;
    default: break;
  }

  if (ts.isArrayTypeNode(node)) return { kind: "array", items: expand(node.elementType) };
  if (ts.isTypeLiteralNode(node)) return objectFrom(node.members, expand);
  if (ts.isParenthesizedTypeNode(node)) return expand(node.type);

  if (ts.isLiteralTypeNode(node)) {
    const literal = node.literal;
    if (ts.isStringLiteral(literal)) return scalar("string");
    if (ts.isNumericLiteral(literal)) return scalar("number");
    if (literal.kind === ts.SyntaxKind.NullKeyword) return scalar("null");
    if (literal.kind === ts.SyntaxKind.TrueKeyword || literal.kind === ts.SyntaxKind.FalseKeyword) {
      return scalar("boolean");
    }
    return UNKNOWN;
  }

  if (ts.isUnionTypeNode(node)) {
    let merged: Shape | null = null;
    for (const member of node.types) {
      const next = expand(member);
      merged = merged === null ? next : mergeShapes(merged, next);
    }
    return merged ?? UNKNOWN;
  }

  // An intersection of object types is the union of their members, which is
  // what `A & B` means for a response body.
  if (ts.isIntersectionTypeNode(node)) {
    let merged: Shape | null = null;
    for (const member of node.types) {
      const next = expand(member);
      merged = merged === null ? next : mergeShapes(merged, next);
    }
    return merged ?? UNKNOWN;
  }

  if (ts.isTypeReferenceNode(node)) {
    const name = ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.right.text;
    const args = node.typeArguments;

    // Container types handled by name, because with `noLib` their declarations
    // do not exist to be resolved.
    if ((name === "Array" || name === "ReadonlyArray") && args?.length === 1) {
      return { kind: "array", items: expand(args[0]!) };
    }
    if ((name === "Promise" || name === "Awaited") && args?.length === 1) return expand(args[0]!);
    if (name === "Record" && args?.length === 2) {
      // The KEYS are not knowable, so nothing can be compared field by field.
      return UNKNOWN;
    }
    if ((name === "Partial" || name === "Readonly") && args?.length === 1) {
      const inner = expand(args[0]!);
      if (inner.kind !== "object") return inner;
      const fields: Record<string, { shape: Shape; present: number }> = {};
      for (const [key, value] of Object.entries(inner.fields)) fields[key] = field(value.shape, true);
      return { kind: "object", samples: 1, fields };
    }

    // A project-declared type. Resolved by the compiler, read by syntax.
    const symbol = checker.getSymbolAtLocation(
      ts.isIdentifier(node.typeName) ? node.typeName : node.typeName.right,
    );
    const target = symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0
      ? (() => { try { return checker.getAliasedSymbol(symbol); } catch { return symbol; } })()
      : symbol;
    const declaration = target?.declarations?.[0];
    if (!declaration) return UNKNOWN;

    // Recursive types exist and must not spin. The key is the declaration's
    // position, which is unique per declaration.
    const key = `${declaration.getSourceFile().fileName}:${declaration.pos}`;
    if (seen.has(key)) return UNKNOWN;
    seen.add(key);
    try {
      if (ts.isInterfaceDeclaration(declaration)) return objectFrom(declaration.members, expand);
      if (ts.isTypeAliasDeclaration(declaration)) return expand(declaration.type);
      if (ts.isEnumDeclaration(declaration)) return scalar("string", "number");
      return UNKNOWN;
    } finally {
      seen.delete(key);
    }
  }

  return UNKNOWN;
}

/**
 * The `/api/...` path a fetch argument names.
 *
 * Handles the three forms generated code actually uses: a bare literal, the
 * `API_BASE + '/api/x'` concatenation the prompt prescribes, and a template
 * with interpolated ids. An interpolation becomes `:id`, which is what
 * templatePath would have produced from a real value anyway, so a declared
 * path and an observed one meet in the same form.
 */
export function fetchPathOf(node: ts.Expression): string | null {
  const text = (expression: ts.Expression): string | null => {
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
      return expression.text;
    }
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      // An unknown part becomes `:id`, exactly as a template interpolation
      // does, and for the same reason: `'/api/riders/' + id` names the same
      // endpoint as `/api/riders/42`.
      //
      // The leading API_BASE becomes `:id` too and is then sliced off by the
      // search for `/api/`, so it costs nothing. Returning "" for it was the
      // first version and it produced `/api/riders/` — a path that matches no
      // observed endpoint, so every by-id wrapper was reported as "never
      // called" while its traffic sat right there.
      return `${text(expression.left) ?? ":id"}${text(expression.right) ?? ":id"}`;
    }
    if (ts.isTemplateExpression(expression)) {
      let out = expression.head.text;
      for (const span of expression.templateSpans) out += `:id${span.literal.text}`;
      return out;
    }
    return null;
  };
  const raw = text(node);
  if (raw === null) return null;
  const at = raw.indexOf("/api/");
  if (at < 0) return null;
  return templatePath(raw.slice(at));
}

/** The method named in a fetch's options object, or GET. */
function methodOf(options: ts.Expression | undefined): string {
  if (!options || !ts.isObjectLiteralExpression(options)) return "GET";
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
      ? property.name.text
      : "";
    if (name !== "method") continue;
    const value = property.initializer;
    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
      return value.text.toUpperCase();
    }
    return "GET";
  }
  return "GET";
}

/** `Promise<T>`'s argument, read off the syntax. */
function returnTypeNode(declaration: ts.SignatureDeclaration): ts.TypeNode | null {
  const annotation = declaration.type;
  if (!annotation) return null;
  if (
    ts.isTypeReferenceNode(annotation) &&
    ts.isIdentifier(annotation.typeName) &&
    annotation.typeName.text === "Promise" &&
    annotation.typeArguments?.length === 1
  ) {
    return annotation.typeArguments[0]!;
  }
  return annotation;
}

function nameOf(declaration: ts.Node): string {
  if ((ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) && declaration.name) {
    return declaration.name.getText();
  }
  const parent = declaration.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return "an unnamed function";
}

/**
 * Every client wrapper that calls `/api/...`, with the structure it says it
 * expects back.
 *
 * Scans the whole project rather than only `src/lib/api.ts`: the prompt asks
 * for that file, and a build that ignored it still deserves to be checked.
 */
/**
 * Whether the client HANDLED this field being absent.
 *
 * Not the same question as whether the access itself used `?.`, which is what
 * a first attempt checked and got wrong: in `data.movies?.length` the optional
 * token sits on `.length`, so the read of `movies` looks unguarded — yet
 * `movies` being absent yields `undefined` and nothing throws. The author has
 * handled it, and a gate that reported it would be telling them to fix working
 * defensive code.
 *
 * Handled when:
 *   data?.movies        the read itself is optional
 *   data.movies?.x      the result is consumed optionally
 *   data.movies ?? []   a fallback is supplied
 *   data.movies || []   likewise
 *   data.movies && ...  the read is a guard
 *
 * Unhandled — and therefore evidence — when the value is used directly:
 *   data.movies.length
 *   data.movies.map(...)
 */
function absenceHandled(node: ts.PropertyAccessExpression): boolean {
  if (node.questionDotToken !== undefined) return true;
  const parent = node.parent;
  if (
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) ||
      ts.isCallExpression(parent)) &&
    parent.expression === node &&
    parent.questionDotToken !== undefined
  ) {
    return true;
  }
  // A read in a TEST position is not a use: it cannot throw whatever the value
  // is, and it is the author saying they expect it to be absent sometimes.
  if (ts.isConditionalExpression(parent) && parent.condition === node) return true;
  if (ts.isIfStatement(parent) && parent.expression === node) return true;
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) {
    return true;
  }
  if (ts.isBinaryExpression(parent) && parent.left === node) {
    const op = parent.operatorToken.kind;
    if (
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return true;
    }
  }
  return dominatedByOwnGuard(node);
}

/**
 * Whether an earlier test of this very expression protects this read.
 *
 * `data.movies && data.movies.length` and
 * `data.movies ? data.movies.length : 0` both contain an UNGUARDED read of
 * `movies` that cannot run when `movies` is absent, because the guard beside
 * it short-circuits. Without this, the second read made the field look
 * required and the gate reported a missing field on code that handles it —
 * and `x && x.y` is far too common in React for that to be acceptable.
 *
 * Matched on the expression's own TEXT, which is the right notion here: both
 * halves are in one file and the question is literally "did the author test
 * this same thing first". Deliberately NOT control-flow analysis — an
 * `if (!data.movies) return;` earlier in the function is still missed, and
 * that limit is recorded rather than guessed at.
 */
function dominatedByOwnGuard(node: ts.PropertyAccessExpression): boolean {
  const text = node.getText();
  for (let child: ts.Node = node, p = node.parent; p; child = p, p = p.parent) {
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (child === p.right && p.left.getText() === text) return true;
    }
    if (ts.isConditionalExpression(p)) {
      if (child === p.whenTrue && p.condition.getText() === text) return true;
      // The mirror: `!data.movies ? 0 : data.movies.length`. Left out, the
      // rule would be arbitrary — the same code with the branches swapped.
      if (
        child === p.whenFalse &&
        ts.isPrefixUnaryExpression(p.condition) &&
        p.condition.operator === ts.SyntaxKind.ExclamationToken &&
        p.condition.operand.getText() === text
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * What the callers of an unannotated wrapper actually read off its result.
 *
 * This is the half of the contract gate that was missing. `declaredApiShapes`
 * read the client's expectation ONLY from a return type annotation, so a
 * wrapper written without one — which is most of them, since nothing in this
 * repo requires one — gave the comparison nothing to do and the gate reported
 * clean. Measured 2026-12-06 on the reported case: a client reading
 * `{movies, genres}` against a server answering `{trending, popular, topRated}`
 * produced TWO precise findings with an annotation and ZERO without.
 *
 * Three read patterns are recognised, all of them local to one function body
 * so no dataflow across calls is attempted:
 *
 *   const { movies } = await getHome();       destructuring
 *   const d = await getHome(); d.movies       through one variable
 *   (await getHome()).movies                  directly
 *
 * It is deliberately CONSERVATIVE, because a false finding sends a repair loop
 * after nothing, which is worse here than staying quiet:
 *
 * - Only field NAMES are collected, never types. Every field gets an unknown
 *   inner shape, so a usage shape can produce `missing-field` and can never
 *   produce `wrong-type` — usage tells you what is read, not what it holds.
 * - A read whose absence the client HANDLED is recorded as OPTIONAL, which
 *   `diffShapes` already treats as "absent is fine". See `absenceHandled` —
 *   the rule is not "did this access use `?.`", which is what a first attempt
 *   checked and got wrong.
 * - A result passed somewhere whole, iterated, or spread yields nothing. Only
 *   a named field read is evidence about a named field.
 * - `null` when nothing is read, so silence stays the default.
 */
function usageShapeOf(
  fn: string,
  sourceFiles: readonly ts.SourceFile[],
  broken: ReadonlySet<string>,
  pathOf: (source: ts.SourceFile) => string,
): Shape | null {
  if (fn === "" || fn === "(anonymous)") return null;
  // name → was EVERY read of it guarded by `?.`
  const fields = new Map<string, boolean>();
  const note = (name: string, optional: boolean): void => {
    if (name === "" || fields.size >= MAX_MEMBERS) return;
    fields.set(name, (fields.get(name) ?? true) && optional);
  };

  /** `fn(...)`, with or without an await around it. */
  const isWrapperCall = (node: ts.Node): boolean =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === fn;
  const unwrapAwait = (node: ts.Expression): ts.Expression =>
    ts.isAwaitExpression(node) ? node.expression
      : ts.isParenthesizedExpression(node) ? unwrapAwait(node.expression)
        : node;

  for (const source of sourceFiles) {
    if (broken.has(pathOf(source))) continue;
    // Cheap reject before walking: the wrapper's name must appear at all.
    if (!source.text.includes(fn)) continue;

    const visit = (node: ts.Node): void => {
      // (await getHome()).movies  /  (await getHome())?.movies
      if (ts.isPropertyAccessExpression(node) && isWrapperCall(unwrapAwait(node.expression))) {
        note(node.name.text, absenceHandled(node));
      }

      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapAwait(node.initializer);
        if (isWrapperCall(init)) {
          // const { movies, genres } = await getHome();
          if (ts.isObjectBindingPattern(node.name)) {
            for (const element of node.name.elements) {
              const key = element.propertyName ?? element.name;
              if (ts.isIdentifier(key)) {
                // A default (`= []`) means the client handles absence.
                note(key.text, element.initializer !== undefined);
              }
            }
          } else if (ts.isIdentifier(node.name)) {
            // const d = await getHome();  …then every d.<field> in the
            // enclosing function. Scoped to that function so a same-named
            // variable elsewhere cannot contribute.
            const held = node.name.text;
            const scope = enclosingBody(node) ?? node.getSourceFile();
            const readsOf = (inner: ts.Node): void => {
              if (
                ts.isPropertyAccessExpression(inner) &&
                ts.isIdentifier(inner.expression) &&
                inner.expression.text === held
              ) {
                note(inner.name.text, absenceHandled(inner));
              }
              ts.forEachChild(inner, readsOf);
            };
            ts.forEachChild(scope, readsOf);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(source, visit);
  }

  if (fields.size === 0) return null;
  const out: Record<string, FieldShape> = {};
  for (const [name, optional] of fields) {
    // present < samples is how `diffShapes` reads "optional", so a guarded
    // read is recorded as absent from the one sample.
    out[name] = { shape: UNKNOWN, present: optional ? 0 : 1 };
  }
  return { kind: "object", samples: 1, fields: out };
}

/** The function body a node sits in, for scoping a variable's reads. */
function enclosingBody(node: ts.Node): ts.Node | null {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (
      ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) ||
      ts.isArrowFunction(p) || ts.isMethodDeclaration(p)
    ) {
      return p.body ?? null;
    }
  }
  return null;
}

export function declaredApiShapes(
  files: Record<string, string>,
  projectKey?: string,
): DeclaredEndpoint[] {
  const view = acquireProject(files, projectKey);
  const { checker, sourceFiles, broken } = view;
  const out: DeclaredEndpoint[] = [];

  for (const source of sourceFiles) {
    const file = view.pathOf(source);
    if (broken.has(file)) continue;

    const visit = (node: ts.Node): void => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        const annotation = returnTypeNode(node);
        // Find the fetch inside THIS function, not inside a nested one, or a
        // helper's URL would be attributed to its caller's return type.
        let found: { path: string; method: string } | null = null;
        const scan = (inner: ts.Node): void => {
          if (found) return;
          if (
            ts.isFunctionDeclaration(inner) || ts.isFunctionExpression(inner) ||
            ts.isArrowFunction(inner) || ts.isMethodDeclaration(inner)
          ) {
            if (inner !== node) return;
          }
          if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === "fetch") {
            const first = inner.arguments[0];
            const path = first ? fetchPathOf(first) : null;
            if (path !== null) found = { path, method: methodOf(inner.arguments[1]) };
          }
          ts.forEachChild(inner, scan);
        };
        ts.forEachChild(node, scan);

        if (found) {
          const hit = found as { path: string; method: string };
          const fn = nameOf(node);
          // An annotation is the stronger claim and is used whenever it
          // exists. Without one the gate used to have NOTHING to compare and
          // reported clean — measured 2026-12-06: a client reading
          // {movies, genres} against a server answering
          // {trending, popular, topRated} produced zero findings when the
          // wrapper was unannotated and two when it was. So the fallback is
          // what the callers READ.
          const usage = annotation ? null : usageShapeOf(fn, sourceFiles, broken, view.pathOf);
          out.push({
            fn,
            method: hit.method,
            path: hit.path,
            shape: annotation ? expandTypeNode(annotation, checker, 0, new Set()) : usage,
            shapeSource: annotation ? "annotation" : usage ? "usage" : null,
            file,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(source, visit);
  }

  return out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}
