import { MemoryClassifier } from "../classification/MemoryClassifier";
import { classifyExtractionFailure, type ExtractionFailureKind } from "../extraction/ExtractionDiagnostics";
import { SecretDetector } from "../filtering/SecretDetector";
import { citationKey, prepareAdvisoryReview } from "./advisoryReviewRequest";
import type { ChangedFile } from "./ChangeSet";
import { lineQuoteDetector } from "./diffQuotes";
import type { InvariantReviewer, InvariantReviewRequest } from "./InvariantReviewer";
import type { KnowledgeGateRule } from "./KnowledgeGate";
import { parseAdvisoryReview, type ParsedAdvisorySuggestion } from "./parseAdvisoryReview";
import type { KnowledgeGateRuleEvaluator, RuleEvaluatorOutcome, RuleEvidence } from "./RuleEvaluator";

export const ADVISORY_REVIEW_EVALUATOR_ID = "advisory_model_review";

export interface AdvisorySuggestion extends ParsedAdvisorySuggestion {
  ruleId: string;
  ruleRevision: number;
}

export type AdvisoryReviewReason =
  | "review_not_enabled"
  | "review_provider_unavailable"
  | "review_rule_withheld"
  | "review_files_withheld"
  | "review_input_too_large"
  | "review_budget_exhausted"
  | "review_invalid_citation"
  | "review_low_confidence"
  | "review_no_suggestions"
  | `review_${ExtractionFailureKind}`;

/** Structured result of one rule review. Contains no diff content, prompt, raw response or provider error text. */
export interface AdvisoryReviewRecord {
  ruleId: string;
  ruleRevision: number;
  suggestions: AdvisorySuggestion[];
  /** Why there are no suggestions; never means that the change was verified. */
  reason?: AdvisoryReviewReason;
  discarded: { invalidCitations: number; lowConfidence: number };
}

export interface AdvisoryReviewOptions {
  /**
   * Explicit consent to send approved rule text and redacted diffs to the reviewer. Without it the
   * evaluator supports no rule and never calls the reviewer, even when invoked directly; credentials alone never imply consent.
   */
  sendRulesAndDiffsToReviewer: boolean;
  reviewer?: InvariantReviewer | undefined;
  /** Also send rules that the memory classifier considers confidential. Defaults to false. */
  includeConfidentialRules?: boolean | undefined;
  timeoutMs?: number | undefined;
  /** Upper bound for the serialized diff in one request. */
  maxDiffCharacters?: number | undefined;
  /** Upper bound for reviewer calls over the evaluator's lifetime; create one evaluator per evaluation. */
  maxReviews?: number | undefined;
  onReview?: ((record: AdvisoryReviewRecord) => void) | undefined;
}

export const defaultAdvisoryReviewLimits = { timeoutMs: 30_000, maxDiffCharacters: 60_000, maxReviews: 20 } as const;

const withheldRationale = "The reviewer flagged this line; its explanation was withheld because it could expose source or unsafe text.";
const maxQuotedCharacters = 24;
const minCodeCharacters = 8;
/** Whole lines of more than one word are withheld from this length on; shorter ones are brackets. */
const minShortLineCharacters = 3;
/** Symbols prose does not use, calls, spaced or doubled minus signs, or sentence punctuation directly followed by text as in `input.amount`. */
const codePunctuation = /[^\p{L}\p{N}\p{M}\s_(),.;:!?'"`\u2018\u2019\u201c\u201d\u2013\u2014-]|[\p{L}\p{N}\p{M}_)\]]\(| - |--|[.:?!][^\s.'"`\u2019\u201d]/u;
const unsafeText = /https?:\/\/|[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i;
const secretDetector = new SecretDetector();
const classifier = new MemoryClassifier(secretDetector);

/**
 * Optional model-assisted evaluator for advisory rules without a typed assertion. It is never part
 * of the default evaluators, never reports `compliant`, and cannot influence `enforcement`.
 */
export function createAdvisoryReviewEvaluator(options: AdvisoryReviewOptions): KnowledgeGateRuleEvaluator {
  const timeoutMs = options.timeoutMs ?? defaultAdvisoryReviewLimits.timeoutMs;
  const maxDiffCharacters = options.maxDiffCharacters ?? defaultAdvisoryReviewLimits.maxDiffCharacters;
  const mayReview = (rule: KnowledgeGateRule): boolean =>
    options.sendRulesAndDiffsToReviewer === true && rule.level === "advisory" && rule.assertion === undefined;
  let remaining = options.maxReviews ?? defaultAdvisoryReviewLimits.maxReviews;

  return {
    id: ADVISORY_REVIEW_EVALUATOR_ID,
    deterministic: false,
    supports: mayReview,
    async evaluate(rule, files): Promise<RuleEvaluatorOutcome> {
      const discarded = { invalidCitations: 0, lowConfidence: 0 };
      let unevaluatedPaths: string[] = [];
      const inconclusive = (reason: AdvisoryReviewReason): RuleEvaluatorOutcome => {
        options.onReview?.({ ruleId: rule.id, ruleRevision: rule.revision, suggestions: [], reason, discarded });
        return { outcome: "unable_to_evaluate", reason, unevaluatedPaths };
      };

      if (!mayReview(rule)) return inconclusive("review_not_enabled");
      if (files.every((file) => file.hunks.length === 0)) return { outcome: "not_applicable", reason: "no_changed_lines" };
      if (!options.reviewer) return inconclusive("review_provider_unavailable");
      if (!mayLeaveMachine(rule, options.includeConfidentialRules === true)) return inconclusive("review_rule_withheld");
      if (remaining <= 0) {
        unevaluatedPaths = files.map((file) => file.path);
        return inconclusive("review_budget_exhausted");
      }
      const prepared = prepareAdvisoryReview(rule, files, maxDiffCharacters);
      unevaluatedPaths = [...prepared.withheldPaths, ...prepared.omittedPaths];
      if (!prepared.request) return inconclusive(prepared.omittedPaths.length > 0 ? "review_input_too_large" : "review_files_withheld");
      remaining -= 1;

      let raw: unknown;
      try {
        raw = await reviewWithTimeout(options.reviewer, prepared.request, timeoutMs);
      } catch (error) {
        return inconclusive(`review_${classifyExtractionFailure(error)}`);
      }
      const parsed = parseAdvisoryReview(raw, rule);
      if (!parsed) return inconclusive("review_invalid_output");

      const safeRationale = rationaleFilter(prepared.sentLines);
      const suggestions = new Map<string, AdvisorySuggestion>();
      for (const { citation, rationale, confidence } of parsed) {
        const key = citationKey(citation.path, citation.side, citation.line);
        if (!prepared.citable.has(key)) {
          discarded.invalidCitations += 1;
        } else if (confidence === "low") {
          discarded.lowConfidence += 1;
        } else {
          const safe = safeRationale(rationale);
          suggestions.set(`${key}\n${safe}`, { ruleId: rule.id, ruleRevision: rule.revision, citation, rationale: safe, confidence });
        }
      }
      if (suggestions.size === 0) {
        return inconclusive(discarded.invalidCitations > 0 ? "review_invalid_citation"
          : discarded.lowConfidence > 0 ? "review_low_confidence" : "review_no_suggestions");
      }
      const accepted = [...suggestions.values()];
      options.onReview?.({ ruleId: rule.id, ruleRevision: rule.revision, suggestions: accepted, discarded });
      return {
        outcome: "violations",
        evidence: accepted.map(toEvidence),
        remediation: "Check this unverified model suggestion against the approved rule before acting on it.",
        unevaluatedPaths
      };
    }
  };
}

function mayLeaveMachine(rule: KnowledgeGateRule, includeConfidential: boolean): boolean {
  if (secretDetector.containsSecretInAnyCase(rule.content)) return false;
  return includeConfidential || classifier.classifySensitivity({ ...rule, sensitivity: "internal" }) !== "confidential";
}

/** Findings address added lines only, so a removed line is reported at file level and named in the text. */
function toEvidence({ citation, rationale, confidence }: AdvisorySuggestion): RuleEvidence {
  const detail = `Unverified model suggestion (${confidence} confidence): ${rationale}`;
  return citation.side === "added"
    ? { path: citation.path, line: citation.line, detail }
    : { path: citation.path, detail: `${detail} (removed base line ${citation.line})` };
}

async function reviewWithTimeout(reviewer: InvariantReviewer, request: InvariantReviewRequest, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error("Advisory review timed out."), { code: "ETIMEDOUT" }));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([reviewer.review(request, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Replaces model text that repeats diff content, looks like a credential, or carries links or hidden characters. */
function rationaleFilter(sentLines: readonly string[]): (rationale: string) => string {
  const quotesLine = lineQuoteDetector(sentLines);
  const shortCodeLines = sentLines.map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= minShortLineCharacters && line.length < minCodeCharacters && /[^\p{L}\p{N}_]/u.test(line));
  const source = sentLines.map((line) => line.replace(/\s+/g, " ")).join("\n");
  const quotesFragment = (text: string, length: number, applies: (fragment: string) => boolean = () => true): boolean => {
    for (let start = 0; start + length <= text.length; start += 1) {
      const fragment = text.slice(start, start + length);
      if (applies(fragment) && source.includes(fragment)) return true;
    }
    return false;
  };
  const quotesCode = (text: string): boolean => quotesFragment(text, minCodeCharacters, (fragment) => codePunctuation.test(fragment));
  return (rationale) => {
    const text = rationale.replace(/\s+/g, " ");
    return unsafeText.test(rationale) || secretDetector.containsSecretInAnyCase(rationale)
      || quotesLine(text) || shortCodeLines.some((line) => text.includes(line)) || quotesFragment(text, maxQuotedCharacters) || quotesCode(text)
      ? withheldRationale
      : rationale;
  };
}
