import ts from "typescript";
import { acquireProject, aliasedSymbolAt, normalizeProjectPath } from "./ts-project.js";

/**
 * Import and export facts, resolved by the TypeScript compiler.
 *
 * dead-code.ts answered the same questions with regexes over comment-stripped
 * text, which can only ever approximate them: a name inside a string counts as
 * a use, a same-named local in another scope counts as a use, and a property
 * access counts as a use. Every one of those errs toward calling code LIVE, so
 * the regex version under-reports — deliberately, because the response to a
 * dead-code finding is deleting code and a wrongly reported live symbol costs a
 * working app.
 *
 * This replaces the approximation where the compiler is exact, and it keeps the
 * same bias: anything it cannot resolve is treated as live.
 *
 * TWO DIFFERENT RESOLUTIONS, on purpose, and mixing them up is a silent bug:
 *
 *  - WITHIN a file, a use of an imported binding resolves to the IMPORT's own
 *    symbol, not to the thing imported. So "is this binding used here" compares
 *    un-aliased symbols.
 *  - ACROSS files, a use in B is an alias of an export in A, so connecting them
 *    requires following the alias. That is `aliasedSymbolAt`.
 */

/** A local binding an import statement brings into scope. */
export interface ImportFact {
  /** The local name, after `as`. */
  local: string;
  /** The specifier exactly as written. */
  source: string;
  /** How the specifier addresses its target. */
  kind: "relative" | "aliased" | "bare";
  /** Whether the compiler found the module the specifier names. */
  resolved: boolean;
  /** Whether any identifier in this file resolves to this binding. */
  used: boolean;
}

/** A named export, and which other files were seen to use it. */
export interface ExportFact {
  name: string;
  referencedFrom: string[];
}

export interface FileFacts {
  path: string;
  imports: ImportFact[];
  exports: ExportFact[];
  /** False when the text did not parse — nothing above may be trusted. */
  parsed: boolean;
}

export interface ProjectFacts {
  byPath: Map<string, FileFacts>;
  /**
   * Project-local specifiers (relative or aliased) that resolved to nothing.
   *
   * Bare package specifiers are deliberately NOT here: `react` cannot resolve
   * under `noLib` with no node_modules in the file set, and a package import
   * can never be the reference that keeps a project export alive. Counting
   * those would make this list permanently non-empty and the signal useless.
   *
   * When this IS non-empty the reference graph has a hole, so "nothing
   * references this export" is not a safe conclusion — the missing edge could
   * be exactly the reference being looked for.
   */
  unresolvedLocal: Array<{ path: string; source: string }>;
  /** True when every file parsed and every project-local specifier resolved. */
  complete: boolean;
}

/** Alias prefixes the project's own `paths` define, e.g. `@/` from `@/*`. */
function aliasPrefixes(options: ts.CompilerOptions): string[] {
  const out: string[] = [];
  for (const key of Object.keys(options.paths ?? {})) {
    const star = key.indexOf("*");
    out.push(star === -1 ? key : key.slice(0, star));
  }
  return out;
}

function classify(source: string, prefixes: string[]): ImportFact["kind"] {
  if (source.startsWith("./") || source.startsWith("../") || source.startsWith("/")) return "relative";
  for (const prefix of prefixes) {
    if (prefix !== "" && source.startsWith(prefix)) return "aliased";
  }
  return "bare";
}

/** Every identifier node in a file, including JSX tag names and type positions. */
function eachIdentifier(source: ts.SourceFile, visit: (node: ts.Identifier) => void): void {
  const walk = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) visit(node);
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(source, walk);
}

/** The binding name nodes an import declaration introduces. */
function importBindings(declaration: ts.ImportDeclaration): ts.Identifier[] {
  const clause = declaration.importClause;
  if (!clause) return []; // side-effect import: binds nothing, so nothing to call dead
  const out: ts.Identifier[] = [];
  if (clause.name) out.push(clause.name);
  const bindings = clause.namedBindings;
  if (bindings) {
    if (ts.isNamespaceImport(bindings)) out.push(bindings.name);
    else for (const element of bindings.elements) out.push(element.name);
  }
  return out;
}

/**
 * JSX under `jsx: "preserve"` does not reference the factory in the AST, so a
 * file whose only use of React is `<div/>` has no identifier resolving to the
 * `React` binding and the compiler would correctly call the import unused —
 * correctly for this program, wrongly for a classic-runtime build, where
 * deleting it breaks compilation. Narrow guard, stated rather than discovered.
 */
function isJsxFactoryBinding(local: string, hasJsx: boolean): boolean {
  return hasJsx && (local === "React" || local === "h" || local === "Fragment");
}

function fileHasJsx(source: ts.SourceFile): boolean {
  let found = false;
  const walk = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) ||
      ts.isJsxFragment(node) || ts.isJsxOpeningElement(node)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(source, walk);
  return found;
}

/**
 * Resolve imports, exports and cross-file references for a whole project in one
 * pass.
 *
 * One traversal, not one per symbol: the reference index is built by resolving
 * every identifier in the program once, so answering "who references this
 * export" is a lookup rather than a search. Asking per symbol would be
 * O(symbols x files) and this is O(identifiers).
 */
export function projectFacts(files: Record<string, string>, projectKey?: string): ProjectFacts {
  const normalized: Record<string, string> = {};
  for (const [rawPath, text] of Object.entries(files)) {
    if (typeof text !== "string") continue;
    normalized[normalizeProjectPath(rawPath)] = text;
  }

  const view = acquireProject(normalized, projectKey);
  const { program, checker, sourceFiles, broken } = view;
  const prefixes = aliasPrefixes(program.getCompilerOptions());

  // ── one pass: every identifier, aliased, recorded against its file ────────
  const referencedBy = new Map<ts.Symbol, Set<string>>();
  for (const source of sourceFiles) {
    const path = view.pathOf(source);
    if (broken.has(path)) continue;
    eachIdentifier(source, (node) => {
      // An import or export clause name is plumbing, not a use: counting it
      // would make every imported symbol look referenced by its importer.
      const parent = node.parent;
      if (
        parent !== undefined &&
        (ts.isImportSpecifier(parent) || ts.isImportClause(parent) ||
         ts.isNamespaceImport(parent) || ts.isExportSpecifier(parent))
      ) return;
      const symbol = aliasedSymbolAt(checker, node);
      if (!symbol) return;
      let paths = referencedBy.get(symbol);
      if (!paths) referencedBy.set(symbol, (paths = new Set()));
      paths.add(path);
    });
  }

  const byPath = new Map<string, FileFacts>();
  const unresolvedLocal: Array<{ path: string; source: string }> = [];

  // ── modules opened at RUN time: import("x"), require("x") ─────────────────
  // `next/dynamic(() => import("@/components/chart"))` is how a Next.js app
  // keeps a heavy client component out of the server bundle, and the
  // identifier pass above never sees it: the compiler does not give `m.Chart`
  // a symbol through an import() type here (measured 2026-12-24, relative and
  // aliased alike). Every export of such a module counts as referenced from
  // the file that opens it. Coarse on purpose — which names `m` reads is not
  // knowable in general, and the cut acts on this graph, so a false "unused"
  // deletes live code while a false "used" costs only a missed tidy-up.
  const openedAtRuntime = new Map<string, Set<string>>();
  for (const source of sourceFiles) {
    const from = view.pathOf(source);
    if (broken.has(from)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const isImportCall = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
        const arg = node.arguments[0];
        if ((isImportCall || isRequire) && arg !== undefined && ts.isStringLiteralLike(arg)) {
          const kind = classify(arg.text, prefixes);
          const target = checker.getSymbolAtLocation(arg)?.declarations?.find(ts.isSourceFile);
          if (target && sourceFiles.includes(target)) {
            const targetPath = view.pathOf(target);
            let set = openedAtRuntime.get(targetPath);
            if (!set) openedAtRuntime.set(targetPath, (set = new Set()));
            set.add(from);
          } else if (kind !== "bare") {
            // A local module this pass cannot place is a missing edge, and a
            // missing edge is exactly what could make live code look dead.
            unresolvedLocal.push({ path: from, source: arg.text });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  for (const source of sourceFiles) {
    const path = view.pathOf(source);
    if (broken.has(path)) {
      byPath.set(path, { path, imports: [], exports: [], parsed: false });
      continue;
    }
    const hasJsx = fileHasJsx(source);

    // Uses inside this file, by the binding's OWN symbol (not aliased).
    const localUses = new Set<ts.Symbol>();
    eachIdentifier(source, (node) => {
      const parent = node.parent;
      if (
        parent !== undefined &&
        (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent))
      ) return;
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol) localUses.add(symbol);
    });

    const imports: ImportFact[] = [];
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const specifierNode = statement.moduleSpecifier;
      if (!ts.isStringLiteral(specifierNode)) continue;
      const specifier = specifierNode.text;
      const kind = classify(specifier, prefixes);
      const resolved = checker.getSymbolAtLocation(specifierNode) !== undefined;
      if (!resolved && kind !== "bare") unresolvedLocal.push({ path, source: specifier });

      for (const binding of importBindings(statement)) {
        const symbol = checker.getSymbolAtLocation(binding);
        const used =
          isJsxFactoryBinding(binding.text, hasJsx) ||
          (symbol !== undefined && localUses.has(symbol));
        imports.push({ local: binding.text, source: specifier, kind, resolved, used });
      }
    }

    // ── named exports, via the module symbol so `export * from` is included ──
    const exports: ExportFact[] = [];
    const moduleSymbol = checker.getSymbolAtLocation(source);
    if (moduleSymbol) {
      for (const exported of checker.getExportsOfModule(moduleSymbol)) {
        if (exported.getName() === "default") continue;
        let target = exported;
        if ((target.flags & ts.SymbolFlags.Alias) !== 0) {
          try { target = checker.getAliasedSymbol(target); } catch { /* keep the alias */ }
        }
        const seen = referencedBy.get(target) ?? referencedBy.get(exported);
        const referencedFrom = [...new Set([...(seen ?? []), ...(openedAtRuntime.get(path) ?? [])])]
          .filter((p) => p !== path).sort();
        exports.push({ name: exported.getName(), referencedFrom });
      }
    }

    byPath.set(path, { path, imports, exports, parsed: true });
  }

  return {
    byPath,
    unresolvedLocal,
    complete: broken.size === 0 && unresolvedLocal.length === 0,
  };
}
