import { createHash } from "node:crypto";
import type { Candidate, Config } from "./config.js";
import { evaluateJob } from "./policy.js";
import type { SourceAdapter } from "./sources.js";
import { sourceRegistry } from "./sources.js";
import type { Store } from "./store.js";
export async function scan(
  config: Config,
  candidate: Candidate,
  store: Store,
  registry: Map<string, SourceAdapter> = sourceRegistry,
  fetcher: typeof fetch = fetch,
) {
  const out = {
    sourcesOk: 0,
    sourcesFailed: 0,
    jobs: 0,
    eligible: 0,
    rejected: 0,
    review: 0,
  };
  const criteriaVersion = createHash("sha256")
    .update(JSON.stringify(config.criteria))
    .digest("hex");
  for (const source of config.sources.filter((s) => s.enabled)) {
    const started = Date.now();
    const adapter = registry.get(source.provider);
    if (!adapter) {
      store.health(
        source.key,
        source.provider,
        "failed",
        0,
        Date.now() - started,
        "unsupported provider",
      );
      out.sourcesFailed++;
      continue;
    }
    try {
      const jobs = await adapter.fetch(source, { fetch: fetcher });
      for (const job of jobs) {
        store.upsertJob(job);
        const e = evaluateJob(job, config.criteria, candidate);
        store.recordEvaluation(job.id, criteriaVersion, e.decision, e.reasons);
        out.jobs++;
        out[e.decision]++;
        if (e.decision === "eligible") store.queue(job.id);
      }
      store.health(
        source.key,
        source.provider,
        "ok",
        jobs.length,
        Date.now() - started,
      );
      out.sourcesOk++;
    } catch (e) {
      const warning = e instanceof Error ? e.message : String(e);
      store.health(
        source.key,
        source.provider,
        warning.startsWith("BROWSER_WORKER_REQUIRED")
          ? "quarantined"
          : "failed",
        0,
        Date.now() - started,
        warning,
      );
      out.sourcesFailed++;
    }
  }
  return out;
}
