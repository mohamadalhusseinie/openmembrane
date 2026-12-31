import { describe, expect, it } from "vitest";
import {
  admissionTerms, lexicalForms, matchesLexicalForms, scoreEntry, tokenize, toLexicalTerm,
} from "@openmembrane/core";
import { entry } from "./helpers";

function admits(query: string, text: string): boolean {
  const forms = lexicalForms(tokenize(text).map(toLexicalTerm));
  return admissionTerms(query).some((term) => matchesLexicalForms(forms, term));
}

describe("lexical normalization", () => {
  it.each([
    ["secret", "secrets"], ["query", "queries"], ["cookie", "cookies"], ["cache", "caches"],
    ["box", "boxes"], ["process", "processes"], ["status", "statuses"], ["alias", "aliases"],
    ["api", "apis"], ["test", "testing"], ["cache", "caching"], ["code", "coding"],
    ["run", "running"], ["add", "adding"], ["install", "installed"], ["commit", "committed"],
    ["retry", "retried"], ["type", "typed"], ["embed", "embedding"], ["embed", "embedded"],
    ["stripe", "striped"], ["strip", "stripping"], ["release", "releases"], ["release", "releasing"],
    ["database", "databases"], ["use", "uses"],
  ])("matches %s and %s in both directions", (left, right) => {
    expect(admits(left, right)).toBe(true);
    expect(admits(right, left)).toBe(true);
  });

  it.each([
    ["note", "not"], ["string", "str"], ["npm", "pnpm"], ["speed", "spe"], ["redis", "redi"],
    ["done", "don't"], ["v1", "v2"], ["Stripe", "strip"], ["stripe", "stripped"], ["striped", "strip"],
    ["plane", "plan"], ["locale", "local"],
  ])("keeps %s and %s distinct", (left, right) => {
    expect(admits(left, right)).toBe(false);
  });

  it("matches compounds by part, by whole, and across separators", () => {
    expect(admits("commit", "Run the pre-commit hook")).toBe(true);
    expect(admits("pre_commits", "Run the pre-commit hook")).toBe(true);
    expect(admits("feature-flags", "Use a feature flag")).toBe(true);
    expect(admits("force", "Never pass --force")).toBe(true);
  });

  it("does not match a query compound on only some of its parts", () => {
    expect(admits("project-b-exclusive", "project_fact")).toBe(false);
  });

  it("keeps non-ASCII letters and treats composed and decomposed text alike", () => {
    expect(tokenize("Größe ÜBER миграции")).toEqual(["größe", "über", "миграции"]);
    expect(admits("Gro\u0308ße", "Größe")).toBe(true);
    expect(admits("Größe", "Grüße")).toBe(false);
  });

  it("matches words inside scripts written without spaces", () => {
    expect(admits("テスト", "pnpmでテストを実行する")).toBe(true);
    expect(admits("pnpm", "pnpmでテストを実行する")).toBe(true);
    expect(admits("部署", "使用标签工作流部署")).toBe(true);
    expect(admits("部署", "使用标签工作流")).toBe(false);
  });

  it("requires every part of a compound that joins spaced and unspaced scripts", () => {
    expect(admits("ci-テスト", "Use CI for releases")).toBe(false);
    expect(admits("テスト_ci", "Use CI for releases")).toBe(false);
    expect(admits("ci-テスト", "CIでテストを実行する")).toBe(true);
    expect(admits("テスト", "Run ci-テスト")).toBe(true);
    expect(admits("- テスト方法", "テストを実行する")).toBe(true);
    expect(admits("-テスト方法", "テストを実行する")).toBe(true);
  });

  it("ignores stop words for admission unless the query has nothing else", () => {
    expect(admits("how do we run the tests", "Keep the changelog short, as we do")).toBe(false);
    expect(admits("the", "Keep the changelog short")).toBe(true);
    expect(admissionTerms("?!")).toEqual([]);
  });

  it("gives inflected and compound matches full overlap and tag credit when ranking", () => {
    const at = Date.parse("2026-05-08T12:00:00.000Z");
    const exact = entry({ content: "Run the hook.", tags: ["commit"] });
    const normalized = entry({ content: "Run the hooks.", tags: ["pre-commits"] });
    const query = tokenize("hook commit");
    expect(scoreEntry(normalized, query, "search", at)).toBeCloseTo(scoreEntry(exact, query, "search", at));
  });

  it("gives silent-e inflections the same overlap as the base word, including word pairs", () => {
    const at = Date.parse("2026-05-08T12:00:00.000Z");
    const query = tokenize("cache release");
    const base = scoreEntry(entry({ content: "Cache release." }), query, "search", at);
    expect(scoreEntry(entry({ content: "Caching releases." }), query, "search", at)).toBeCloseTo(base);
    expect(scoreEntry(entry({ content: "Cache-control release." }), query, "search", at)).toBeLessThan(base);
  });

  it("ranks a whole compound above its scattered parts", () => {
    const at = Date.parse("2026-05-08T12:00:00.000Z");
    const whole = entry({ content: "Use feature-flags." });
    const scattered = entry({ content: "Flag every breaking feature." });
    const query = tokenize("feature-flag");
    expect(scoreEntry(whole, query, "search", at)).toBeGreaterThan(scoreEntry(scattered, query, "search", at));
  });
});
