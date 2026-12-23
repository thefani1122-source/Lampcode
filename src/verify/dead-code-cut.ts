/**
 * Remove what `findDeadCode` found, by program rather than by model.
 *
 * WHY THIS EXISTS — the real E2B build of 2026-12-23. After the loop had left
 * the project with its page, types and tests all passing, the cut stage sent
 * three unreferenced type exports in `lib/expenses.ts` to a dispatch with NO
 * tools and asked for "the COMPLETE corrected file". The model removed the
 * three `export` keywords and retyped the other fifty-six lines from memory.
 * That is the shape bite 29 and the repair guard both exist for: a mechanical
 * edit paid for as a rewrite, where the rewrite is the risk. The edit itself
 * is exactly decidable — the findings name the file, the symbol and the kind,
 * from compiler-resolved facts — so it is made here, by the TypeScript parser,
 * touching only the bytes it names.
 *
 * What each kind becomes:
 *
 *  - `unused-import` — the binding leaves its import. An import left with no
 *    bindings goes entirely in a TypeScript file (the compiler and every
 *    bundler drop it there anyway, so nothing that ran stops running) and
 *    becomes a bare `import "x"` in a JavaScript one, where a module's side
 *    effects do run and are not ours to remove.
 *  - `unreferenced-export` — if the file still uses the symbol, only the
 *    `export` goes: it is the export that nothing reads, not the code. If
 *    nothing in the file uses it either, the declaration goes, with its own
 *    doc comment. That second case is the one this stage exists for: the
 *    implementation an edit replaced and left behind.
 *
 * Fails CLOSED, per finding and per file. A symbol declared more than once
 * (overloads, declaration merging), declared beside another in one `export
 * const a = 1, b = 2`, or not found at all is SKIPPED and named; and a file
 * whose result does not parse is returned untouched. Deleting code is the most
 * expensive thing in this pipeline to be wrong about, so the answer to "not
 * sure" is always "leave it".
 *
 * `never-rendered` and `orphan-stylesheet` are never cut — see the caller.
 */
import ts from "typescript";
import { isConventionEntry, type DeadCodeFinding } from "./dead-code.js";

export type CutAction =
  | "removed-import"
  | "removed-export-keyword"
  | "removed-declaration"
  | "removed-from-export-list";

export type CutResult = {
  code: string;
  applied: Array<{ symbol: string; kind: DeadCodeFinding["kind"]; action: CutAction }>;
  skipped: Array<{ symbol: string; kind: DeadCodeFinding["kind"]; reason: string }>;
};

type Edit = { start: number; end: number; text: string };

function scriptKind(path: string): ts.ScriptKind {
  if (/\.tsx$/.test(path)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(path)) return ts.ScriptKind.JSX;
  if (/\.(?:m|c)?js$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isJavaScript(path: string): boolean {
  return /\.(?:m|c)?jsx?$/.test(path);
}

function parse(path: string, code: string): ts.SourceFile {
  return ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, scriptKind(path));
}

/** Syntax errors only: the program is not type-checked here, `tsc` does that. */
function parsesCleanly(path: string, code: string): boolean {
  const sf = parse(path, code) as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] };
  return (sf.parseDiagnostics?.length ?? 0) === 0;
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function hasDefaultModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
}

/** The names a top-level statement DECLARES, and whether it declares them alone. */
function declaredNames(stmt: ts.Statement): { names: string[]; single: boolean } {
  if (
    ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) ||
    ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt) || ts.isModuleDeclaration(stmt)
  ) {
    const name = stmt.name && ts.isIdentifier(stmt.name) ? stmt.name.text : undefined;
    return { names: name ? [name] : [], single: true };
  }
  if (ts.isVariableStatement(stmt)) {
    const names: string[] = [];
    let destructured = false;
    for (const d of stmt.declarationList.declarations) {
      if (ts.isIdentifier(d.name)) names.push(d.name.text);
      else destructured = true;
    }
    return { names, single: names.length === 1 && !destructured };
  }
  return { names: [], single: false };
}

/** Identifier uses of `name` in the file, other than the declaration names themselves. */
function localUses(sf: ts.SourceFile, name: string, declarationNames: Set<ts.Node>): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name && !declarationNames.has(node)) {
      // `export { name }` is the export itself, not a use.
      if (!(ts.isExportSpecifier(node.parent) && node.parent.parent.parent.moduleSpecifier === undefined)) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return count;
}

/** The whole statement, its doc comment and the line break after it. */
function statementRange(sf: ts.SourceFile, stmt: ts.Node): { start: number; end: number } {
  const start = stmt.getStart(sf, true);
  let end = stmt.getEnd();
  const text = sf.text;
  if (text[end] === "\r" && text[end + 1] === "\n") end += 2;
  else if (text[end] === "\n") end += 1;
  // Take the leading indentation of the line too, so no stray spaces are left.
  let lineStart = start;
  while (lineStart > 0 && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")) lineStart--;
  const atLineStart = lineStart === 0 || text[lineStart - 1] === "\n";
  return { start: atLineStart ? lineStart : start, end };
}

/** Rebuild an import from the bindings kept, preserving each kept binding's own text. */
function rebuildImport(
  sf: ts.SourceFile,
  decl: ts.ImportDeclaration,
  remove: Set<string>,
): { text: string | null; removed: string[] } {
  const clause = decl.importClause!;
  const removed: string[] = [];
  let defaultName: string | null = null;
  if (clause.name) {
    if (remove.has(clause.name.text)) removed.push(clause.name.text);
    else defaultName = clause.name.getText(sf);
  }
  let named: string | null = null;
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) {
    if (remove.has(bindings.name.text)) removed.push(bindings.name.text);
    else named = bindings.getText(sf);
  } else if (bindings && ts.isNamedImports(bindings)) {
    const kept: string[] = [];
    for (const el of bindings.elements) {
      if (remove.has(el.name.text)) removed.push(el.name.text);
      else kept.push(el.getText(sf));
    }
    if (kept.length > 0) named = `{ ${kept.join(", ")} }`;
  }
  if (removed.length === 0) return { text: null, removed };
  if (defaultName === null && named === null) return { text: "", removed };
  const typeKw = clause.isTypeOnly ? "type " : "";
  const parts = [defaultName, named].filter((p): p is string => p !== null).join(", ");
  const semi = sf.text.slice(decl.getStart(sf), decl.getEnd()).trimEnd().endsWith(";") ? ";" : "";
  const attrs = decl.attributes ? ` ${decl.attributes.getText(sf)}` : "";
  return { text: `import ${typeKw}${parts} from ${decl.moduleSpecifier.getText(sf)}${attrs}${semi}`, removed };
}

/**
 * Apply the findings for ONE file. Findings for other paths are ignored, so a
 * caller may pass the whole list.
 */
export function cutDeadCode(path: string, code: string, findings: readonly DeadCodeFinding[]): CutResult {
  const mine = findings.filter((f) => f.path === path);
  const applied: CutResult["applied"] = [];
  const skipped: CutResult["skipped"] = [];
  if (mine.length === 0) return { code, applied, skipped };

  const sf = parse(path, code);
  const edits: Edit[] = [];

  // ── unused imports, one rebuild per declaration ──────────────────────────
  const unusedImports = new Set(mine.filter((f) => f.kind === "unused-import").map((f) => f.symbol));
  const importsSeen = new Set<string>();
  if (unusedImports.size > 0) {
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
      const { text, removed } = rebuildImport(sf, stmt, unusedImports);
      if (removed.length === 0) continue;
      for (const r of removed) importsSeen.add(r);
      if (text === "") {
        if (isJavaScript(path)) {
          const semi = stmt.getText(sf).trimEnd().endsWith(";") ? ";" : "";
          edits.push({ start: stmt.getStart(sf), end: stmt.getEnd(), text: `import ${stmt.moduleSpecifier.getText(sf)}${semi}` });
        } else {
          const r = statementRange(sf, stmt);
          edits.push({ start: r.start, end: r.end, text: "" });
        }
      } else if (text !== null) {
        edits.push({ start: stmt.getStart(sf), end: stmt.getEnd(), text });
      }
      for (const r of removed) applied.push({ symbol: r, kind: "unused-import", action: "removed-import" });
    }
    for (const s of unusedImports) {
      if (!importsSeen.has(s)) skipped.push({ symbol: s, kind: "unused-import", reason: "no import in this file binds that name" });
    }
  }

  // ── unreferenced exports ─────────────────────────────────────────────────
  for (const finding of mine.filter((f) => f.kind === "unreferenced-export")) {
    const name = finding.symbol;
    const declaring = sf.statements.filter((s) => declaredNames(s).names.includes(name));
    const listing = sf.statements.filter(
      (s): s is ts.ExportDeclaration =>
        ts.isExportDeclaration(s) && !!s.exportClause && ts.isNamedExports(s.exportClause) &&
        s.exportClause.elements.some((e) => e.name.text === name),
    );
    const skip = (reason: string) => skipped.push({ symbol: name, kind: finding.kind, reason });

    // Second line of defence: the finder already leaves these files out. A
    // framework reads their exports (Next.js `metadata` in a layout) with no
    // import anywhere — the real build of 2026-12-23 lost its <title> to this.
    if (isConventionEntry(path)) {
      skip("this file is loaded by its framework, which reads its exports without an import");
      continue;
    }

    if (listing.length + declaring.filter(hasExportModifier).length !== 1) {
      skip("it is exported in more than one place, or nowhere this cut can read");
      continue;
    }
    if (declaring.length > 1) {
      skip("it is declared more than once (overloads or a merged declaration)");
      continue;
    }

    if (listing.length === 1) {
      // `export { a, b }` or `export { a } from "./x"`: take it out of the list.
      const decl = listing[0]!;
      const elements = (decl.exportClause as ts.NamedExports).elements;
      const kept = elements.filter((e) => e.name.text !== name).map((e) => e.getText(sf));
      if (kept.length === 0) {
        const r = statementRange(sf, decl);
        edits.push({ start: r.start, end: r.end, text: "" });
      } else {
        const typeKw = decl.isTypeOnly ? "type " : "";
        const from = decl.moduleSpecifier ? ` from ${decl.moduleSpecifier.getText(sf)}` : "";
        const semi = decl.getText(sf).trimEnd().endsWith(";") ? ";" : "";
        edits.push({ start: decl.getStart(sf), end: decl.getEnd(), text: `export ${typeKw}{ ${kept.join(", ")} }${from}${semi}` });
      }
      applied.push({ symbol: name, kind: finding.kind, action: "removed-from-export-list" });
      continue;
    }

    const stmt = declaring[0]!;
    if (!hasExportModifier(stmt)) { skip("its declaration is not the export"); continue; }
    if (hasDefaultModifier(stmt)) { skip("it is the default export"); continue; }
    if (!declaredNames(stmt).single) {
      skip("it is declared in one statement with other names, so the statement cannot go and the export cannot be split");
      continue;
    }
    const nameNodes = new Set<ts.Node>();
    const named = (stmt as ts.DeclarationStatement).name ??
      (ts.isVariableStatement(stmt) ? stmt.declarationList.declarations[0]!.name : undefined);
    if (named) nameNodes.add(named);

    if (localUses(sf, name, nameNodes) > 0) {
      const mod = ((ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined) ?? []).find((m) => m.kind === ts.SyntaxKind.ExportKeyword)!;
      let end = mod.getEnd();
      while (end < code.length && (code[end] === " " || code[end] === "\t")) end++;
      edits.push({ start: mod.getStart(sf), end, text: "" });
      applied.push({ symbol: name, kind: finding.kind, action: "removed-export-keyword" });
    } else {
      const r = statementRange(sf, stmt);
      edits.push({ start: r.start, end: r.end, text: "" });
      applied.push({ symbol: name, kind: finding.kind, action: "removed-declaration" });
    }
  }

  for (const f of mine) {
    if (f.kind !== "unused-import" && f.kind !== "unreferenced-export") {
      skipped.push({ symbol: f.symbol, kind: f.kind, reason: "this kind is never cut" });
    }
  }

  if (edits.length === 0) return { code, applied: [], skipped };

  // Overlapping edits mean two findings touched one span; that is not a state
  // this cut can reason about, so it touches nothing.
  edits.sort((a, b) => a.start - b.start);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i]!.start < edits[i - 1]!.end) {
      return {
        code,
        applied: [],
        skipped: [...skipped, ...applied.map((a) => ({ symbol: a.symbol, kind: a.kind, reason: "two findings overlapped in one place, so nothing in this file was cut" }))],
      };
    }
  }
  let out = code;
  for (const e of [...edits].reverse()) out = out.slice(0, e.start) + e.text + out.slice(e.end);

  if (!parsesCleanly(path, out)) {
    return {
      code,
      applied: [],
      skipped: [...skipped, ...applied.map((a) => ({ symbol: a.symbol, kind: a.kind, reason: "the cut file did not parse, so nothing in this file was cut" }))],
    };
  }
  return { code: out, applied, skipped };
}
