export class MissingAuthoritativeFactError extends Error {
  constructor(key: string) {
    super(`missing authoritative fact: ${key}`);
    this.name = "MissingAuthoritativeFactError";
  }
}

type Evidence = Readonly<{ id: string; text: string }>;

export class AuthoritativeAnswers {
  readonly #facts: Readonly<Record<string, unknown>>;
  readonly #evidence: Readonly<Record<string, Evidence>>;

  constructor(authority: {
    facts: Readonly<Record<string, unknown>>;
    evidence: Readonly<Record<string, Evidence>>;
  }) {
    this.#facts = authority.facts;
    this.#evidence = Object.fromEntries(
      Object.values(authority.evidence).map((item) => [item.id, item]),
    );
  }

  fact(key: string): unknown {
    if (!Object.hasOwn(this.#facts, key))
      throw new MissingAuthoritativeFactError(key);
    return this.#facts[key];
  }

  narrative(evidenceIds: readonly string[]) {
    if (evidenceIds.length === 0)
      throw new Error("narrative requires authoritative evidence");
    const evidence = evidenceIds.map((id) => {
      const item = this.#evidence[id];
      if (!item || item.id !== id)
        throw new Error(`authoritative evidence not found: ${id}`);
      return item;
    });
    return {
      text: evidence.map((item) => item.text).join("\n"),
      evidenceIds: [...evidenceIds],
    };
  }
}
