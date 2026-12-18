export class MissingAuthoritativeFactError extends Error {
  constructor(key: string) {
    super(`missing authoritative fact: ${key}`);
    this.name = "MissingAuthoritativeFactError";
  }
}

type Evidence = Readonly<{ id: string; text: string }>;
export type AuthoritativeFact = Readonly<
  | { value: unknown; provenance: string }
  | { policy: "ask_each_time" | "block_if_unknown" }
>;

export type FactResolution =
  | Readonly<{
      status: "resolved";
      answer: Readonly<{
        kind: "fact";
        key: string;
        value: unknown;
        provenance: string;
      }>;
    }>
  | Readonly<{
      status: "blocked_missing_fact";
      error: Readonly<{
        code: "missing_authoritative_fact";
        key: string;
        message: string;
      }>;
    }>
  | Readonly<{
      status: "ask_each_time";
      policy: "ask_each_time";
      key: string;
    }>
  | Readonly<{
      status: "block_if_unknown";
      policy: "block_if_unknown";
      key: string;
    }>;

export type NarrativeResolution =
  | Readonly<{
      status: "resolved";
      answer: Readonly<{
        kind: "narrative";
        text: string;
        evidenceIds: string[];
      }>;
    }>
  | Readonly<{
      status: "blocked_missing_fact";
      error: Readonly<{
        code: "missing_authoritative_evidence";
        evidenceIds: string[];
        message: string;
      }>;
    }>;

export class AuthoritativeAnswers {
  readonly #facts: Readonly<Record<string, AuthoritativeFact>>;
  readonly #evidence: Readonly<Record<string, Evidence>>;

  constructor(authority: {
    facts: Readonly<Record<string, AuthoritativeFact>>;
    evidence: Readonly<Record<string, Evidence>>;
  }) {
    this.#facts = authority.facts;
    this.#evidence = Object.fromEntries(
      Object.values(authority.evidence).map((item) => [item.id, item]),
    );
  }

  fact(key: string): unknown {
    const result = this.resolveFact(key);
    if (result.status !== "resolved")
      throw new MissingAuthoritativeFactError(key);
    return result.answer.value;
  }

  resolveFact(key: string): FactResolution {
    const fact = this.#facts[key];
    if (fact && "policy" in fact) {
      if (fact.policy === "ask_each_time")
        return { status: "ask_each_time", policy: "ask_each_time", key };
      return { status: "block_if_unknown", policy: "block_if_unknown", key };
    }
    if (
      !Object.hasOwn(this.#facts, key) ||
      !fact ||
      !("value" in fact) ||
      fact.value === undefined ||
      (typeof fact.value === "string" && fact.value.trim().length === 0) ||
      fact.provenance.trim().length === 0
    )
      return {
        status: "blocked_missing_fact",
        error: {
          code: "missing_authoritative_fact",
          key,
          message: `missing authoritative fact: ${key}`,
        },
      };
    return {
      status: "resolved",
      answer: {
        kind: "fact",
        key,
        value: fact.value,
        provenance: fact.provenance,
      },
    };
  }

  narrative(evidenceIds: readonly string[]) {
    const result = this.resolveNarrative(evidenceIds);
    if (result.status === "blocked_missing_fact")
      throw new Error(result.error.message);
    return {
      text: result.answer.text,
      evidenceIds: result.answer.evidenceIds,
    };
  }

  resolveNarrative(evidenceIds: readonly string[]): NarrativeResolution {
    const missingIds = evidenceIds.filter((id) => {
      const item = this.#evidence[id];
      return !item || item.id !== id || item.text.trim().length === 0;
    });
    if (evidenceIds.length === 0 || missingIds.length > 0) {
      const unresolved = evidenceIds.length === 0 ? [] : missingIds;
      return {
        status: "blocked_missing_fact",
        error: {
          code: "missing_authoritative_evidence",
          evidenceIds: [...unresolved],
          message:
            evidenceIds.length === 0
              ? "narrative requires authoritative evidence"
              : `authoritative evidence not found: ${unresolved.join(", ")}`,
        },
      };
    }
    return {
      status: "resolved",
      answer: {
        kind: "narrative",
        text: evidenceIds.map((id) => this.#evidence[id]!.text).join("\n"),
        evidenceIds: [...evidenceIds],
      },
    };
  }
}
