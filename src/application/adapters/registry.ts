import { detectionInputSchema, type AtsAdapter, type DetectionInput } from "./types.js";

export class AdapterDetectionError extends Error {
  constructor(
    readonly code: "unsupported" | "ambiguous",
    message: string,
  ) {
    super(message);
    this.name = "AdapterDetectionError";
  }
}

export class AtsAdapterRegistry {
  readonly #adapters: readonly AtsAdapter[];

  constructor(adapters: readonly AtsAdapter[]) {
    const ids = adapters.map(({ id }) => id);
    if (new Set(ids).size !== ids.length)
      throw new TypeError("adapter IDs must be unique");
    this.#adapters = Object.freeze([...adapters]);
  }

  list() {
    return this.#adapters;
  }

  async detect(raw: DetectionInput) {
    const input = detectionInputSchema.parse(raw);
    const results = await Promise.all(
      this.#adapters.map(async (adapter) => ({
        adapter,
        detection: await adapter.detect(input),
      })),
    );
    const matches = results.filter(({ detection }) => detection.matched);
    if (matches.length === 0)
      throw new AdapterDetectionError("unsupported", "unsupported ATS: no adapter matched");
    if (matches.length > 1)
      throw new AdapterDetectionError(
        "ambiguous",
        `ambiguous ATS detection: ${matches.map(({ adapter }) => adapter.id).sort().join(", ")}`,
      );
    return matches[0]!;
  }
}