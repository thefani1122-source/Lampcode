import ts from "typescript";
import { acquireProject } from "./ts-project.js";
import { mergeShapes, templatePath, type Shape } from "./http-shape.js";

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
  /** The structure the client expects, or null when it declared no return type. */
  shape: Shape | null;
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
          out.push({
            fn: nameOf(node),
            method: hit.method,
            path: hit.path,
            shape: annotation ? expandTypeNode(annotation, checker, 0, new Set()) : null,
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
