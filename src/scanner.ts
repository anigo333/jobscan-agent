import { createHash } from "node:crypto";
import type { Candidate, Config, Criteria } from "./config.js";
import { evaluateJob } from "./policy.js";
import type { NormalizedJob, SourceAdapter } from "./sources.js";
import { sourceRegistry } from "./sources.js";
import type { Store } from "./store.js";

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
function hash(value: unknown) {
  return createHash("sha256").update(stable(value)).digest("hex");
}
export const criteriaVersion = (criteria: Criteria) =>
  hash(
    Object.fromEntries(
      Object.entries(criteria).map(([key, value]) => [
        key,
        Array.isArray(value) ? [...new Set(value)].sort() : value,
      ]),
    ),
  );
export const jobContentHash = (job: NormalizedJob) =>
  hash({
    provider: job.provider,
    sourceKey: job.sourceKey,
    title: job.title,
    company: job.company,
    canonicalUrl: job.canonicalUrl,
    requisition: job.requisition ?? null,
    description: job.description,
    locations: job.locations,
    postedAt: job.postedAt ?? null,
    compensation: job.compensation ?? null,
    active: job.active !== false,
  });
export type FrozenEvaluationIdentity = Readonly<{
  profileId: string;
  profileVersion: number;
  criteriaVersion: string;
  jobContentHash: string;
}>;
export const frozenEvaluationIdentityMatches = (
  queued: FrozenEvaluationIdentity,
  current: FrozenEvaluationIdentity,
) =>
  queued.profileId === current.profileId &&
  queued.profileVersion === current.profileVersion &&
  queued.criteriaVersion === current.criteriaVersion &&
  queued.jobContentHash === current.jobContentHash;
export type ScanProfile = {
  profileId: string;
  profileVersion: number;
  candidate: Candidate;
};
function resolveProfile(input: ScanProfile | Candidate): ScanProfile {
  if ("candidate" in input) return input;
  return {
    profileId: `legacy-candidate:${hash(input)}`,
    profileVersion: input.version,
    candidate: input,
  };
}

export async function scan(
  config: Config,
  input: ScanProfile | Candidate,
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
  const profile = resolveProfile(input);
  const version = criteriaVersion(config.criteria);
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
        const evaluation = evaluateJob(job, config.criteria, profile.candidate);
        const frozen = store.recordEvaluation({
          job,
          profileId: profile.profileId,
          profileVersion: profile.profileVersion,
          criteriaVersion: version,
          jobContentHash: jobContentHash(job),
          decision: evaluation.decision,
          reasons: evaluation.reasons,
        });
        out.jobs++;
        out[evaluation.decision]++;
        if (config.application.enabled && evaluation.decision === "eligible")
          store.queueEvaluation(frozen.id);
      }
      store.health(
        source.key,
        source.provider,
        "ok",
        jobs.length,
        Date.now() - started,
      );
      out.sourcesOk++;
    } catch (error) {
      const warning = error instanceof Error ? error.message : String(error);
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

export function previewFixedCohort(
  store: Store,
  evaluationIds: number[],
  criteria: Criteria,
  candidate: Candidate,
) {
  const version = criteriaVersion(criteria);
  return store.evaluationCohort(evaluationIds).map((frozen) => {
    const result = evaluateJob(frozen.job, criteria, candidate);
    return {
      evaluationId: frozen.id,
      jobId: frozen.job.id,
      criteriaVersion: version,
      decision: result.decision,
      reasons: result.reasons,
    };
  });
}
