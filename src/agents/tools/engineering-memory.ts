/**
 * Engineering Memory Retrieval Tools
 *
 * Provides selective metadata-first retrieval of past engineering decisions,
 * bug fix rationales, and symbol history for the current project.
 */

import { EngineeringMemoryManager, type ChangeType } from "../../context/engineering-memory.js";

/**
 * Shorten one field of a LIST entry, and say that it was shortened.
 *
 * This file's own header calls itself "metadata-first retrieval" and the search
 * handler did not do it: it printed `userRequirement` (up to 12,000 chars) and
 * `rationale` whole, for up to ten records. That was harmless only while every
 * rationale was the same one-line constant. From 2026-12-10 the rationale is
 * the model's own notes — up to 3,000 characters a record — so ten records
 * would be ~30,000 characters against `AGENTIC_TOOL_RESULT_CHARS` (20,000),
 * and the cap would cut the list off mid-record. A severed sentence reads as a
 * complete reason, which is worse than a short one, so the shortening happens
 * HERE where it can be labelled and the full text stays one call away.
 */
function clipForList(value: string, max: number): string {
  const text = value.trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)} […${text.length - max} more characters; call get_engineering_decision for the full text]`;
}
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

export const searchEngineeringDecisionsHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> => {
  if (!ctx.projectId) {
    return "Engineering memory is project-scoped. No active project ID in current execution context.";
  }

  const query = typeof args["query"] === "string" ? args["query"] : undefined;
  const changeType = typeof args["change_type"] === "string" ? (args["change_type"] as ChangeType) : undefined;
  const filePath = typeof args["file_path"] === "string" ? args["file_path"] : undefined;
  const symbol = typeof args["symbol"] === "string" ? args["symbol"] : undefined;
  const tag = typeof args["tag"] === "string" ? args["tag"] : undefined;
  const limit = typeof args["limit"] === "number" ? Math.min(args["limit"], 10) : 5;

  const records = await EngineeringMemoryManager.searchDecisions(ctx.projectId, {
    query,
    changeType,
    filePath,
    symbol,
    tag,
    limit,
  });

  if (records.length === 0) {
    // An empty search and an unsearchable project are different findings.
    return (
      "No engineering decision matched the search criteria. This project's memory was searched " +
      "and held nothing matching — it is not that the memory could not be read. Try a broader " +
      "`query`, or search by `file_path` or `tag` instead."
    );
  }

  const lines = [
    `Found ${records.length} engineering decision(s) for this project.`,
    `Each entry below is SHORTENED. Call get_engineering_decision with an ID for the whole record.`,
    ...records.map((r) => {
      const statusTag = r.verificationStatus === "verified" ? "[VERIFIED]" : `[${r.verificationStatus.toUpperCase()}]`;
      const supersededTag = r.supersededBy ? ` (SUPERSEDED by ${r.supersededBy})` : "";
      return (
        `- ID: ${r.id} | Type: ${r.changeType} | ${statusTag}${supersededTag}` +
        `\n  Requirement: ${clipForList(r.userRequirement, 240)}` +
        `\n  Decision: ${clipForList(r.decision, 240)}` +
        `\n  Rationale: ${clipForList(r.rationale, 400)}` +
        `\n  Root Cause: ${r.rootCause ?? "unknown"}`
      );
    }),
  ];

  return lines.join("\n");
};

export const getEngineeringDecisionHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> => {
  if (!ctx.projectId) {
    return "Engineering memory is project-scoped. No active project ID in current execution context.";
  }

  const id = typeof args["id"] === "string" ? args["id"] : "";
  if (!id) {
    return "Error: valid decision id is required.";
  }

  const record = await EngineeringMemoryManager.getDecision(id, ctx.projectId);
  if (!record) {
    return `Engineering decision with ID "${id}" not found in this project.`;
  }

  return [
    `=== ENGINEERING DECISION RECORD: ${record.id} ===`,
    `Project: ${record.projectId}`,
    `Type: ${record.changeType}`,
    `Status: ${record.verificationStatus.toUpperCase()}`,
    `Confidence: ${record.confidence}`,
    `Requirement: ${record.userRequirement}`,
    record.observedFailure ? `Observed Failure: ${record.observedFailure}` : null,
    `Root Cause: ${record.rootCause ?? "unknown"}`,
    `Rationale: ${record.rationale}`,
    `Decision: ${record.decision}`,
    `Implementation: ${record.implementation}`,
    record.affectedFiles.length ? `Affected Files: ${record.affectedFiles.join(", ")}` : null,
    record.affectedSymbols.length ? `Affected Symbols: ${record.affectedSymbols.join(", ")}` : null,
    record.diffSummary ? `Diff Summary: ${record.diffSummary}` : null,
    record.verificationResult ? `Verification Result: ${record.verificationResult}` : null,
    record.supersededBy ? `SUPERSEDED BY: ${record.supersededBy}` : null,
    record.supersedes.length ? `Supersedes: ${record.supersedes.join(", ")}` : null,
    record.tags.length ? `Tags: ${record.tags.join(", ")}` : null,
    `Created At: ${record.createdAt.toISOString()}`,
    `================================================`,
  ]
    .filter(Boolean)
    .join("\n");
};

export const getSymbolHistoryHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> => {
  if (!ctx.projectId) {
    return "Engineering memory is project-scoped. No active project ID in current execution context.";
  }

  const target = typeof args["target"] === "string" ? args["target"] : "";
  if (!target) {
    return "Error: target file path or symbol name is required.";
  }

  const history = await EngineeringMemoryManager.getSymbolHistory(ctx.projectId, target);
  if (history.length === 0) {
    return (
      `This project's memory was searched and holds no past decision affecting "${target}". ` +
      `That is an empty result, not a failure to look.`
    );
  }

  return [
    `Historical engineering changes affecting "${target}":`,
    ...history.map(
      (h) =>
        `- [${h.changeType.toUpperCase()}] ${h.id} (${h.createdAt.toISOString().slice(0, 10)}): ${h.decision}\n  Root cause: ${h.rootCause ?? "unknown"} | Status: ${h.verificationStatus}`,
    ),
  ].join("\n");
};
