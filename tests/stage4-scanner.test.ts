import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Candidate, Config } from "../src/config.js";
import {
  criteriaVersion,
  jobContentHash,
  previewFixedCohort,
  scan,
} from "../src/scanner.js";
import type { NormalizedJob, SourceAdapter } from "../src/sources.js";
import { Store } from "../src/store.js";

const candidate: Candidate = {
  version: 1,
  identity: { name: "Synthetic Candidate", email: "synthetic@example.test" },
  workAuthorization: { countries: ["US"], requiresSponsorship: false },
  locations: { countries: ["US"], remote: true, relocation: false },
  approvedAnswers: {},
};
const config: Config = {
  version: 2,
  ai: { provider: "unconfigured", model: "" },
  browser: { backend: "unconfigured", headless: true },
  maxApplicationsPerDay: 1,
  sources: [{ provider: "fixture", key: "board", options: {}, enabled: true }],
  criteria: {
    includeTitles: ["Engineering"],
    excludeTitles: [],
    countries: ["US"],
    remote: true,
    relocation: false,
    currency: "USD",
    postedWithinDays: 30,
    excludedCompanies: [],
    requiredKeywords: [],
    excludedKeywords: [],
    requireWorkAuthorizationMatch: true,
  },
  application: {
    enabled: false,
    mode: "autonomous",
    maxApplicationsPerDay: 1,
    maxConcurrent: 1,
    allowedAdapters: ["greenhouse"],
    receiptRequired: true,
    captcha: {
      mode: "autonomous",
      maxAttempts: 0,
      onFailure: "automation_blocked",
    },
    unknownRequiredAnswer: { action: "blocked_missing_fact" },
    authentication: { action: "automation_blocked" },
    legalControl: { action: "blocked_missing_fact" },
    resumeSource: "resume.md",
    candidateProfile: "candidate.yaml",
  },
  integrations: { hermes: { enabled: false } },
};
const baseJob: NormalizedJob = {
  id: "fixture:board:1",
  provider: "fixture",
  sourceKey: "board",
  title: "Engineering Director",
  company: "Synthetic Corp",
  canonicalUrl: "https://example.test/jobs/1",
  requisition: "SYN-1",
  description: "Lead distributed systems.",
  locations: [{ country: "US", remote: true }],
  postedAt: new Date().toISOString(),
};
const adapter = (current: () => NormalizedJob): SourceAdapter => ({
  name: "fixture",
  capabilities: {
    discoveryMode: "public-api",
    stability: "documented",
    supportsCanonicalDetail: true,
    supportsCompensation: false,
    supportsPostedAt: true,
    supportsApplication: "custom",
    requiredDomains: ["example.test"],
    browserRequired: false,
  },
  parse: () => [],
  fetch: async () => [current()],
});
async function freshStore(prefix: string) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  return { root, store: new Store(path.join(root, "jobscan.db")) };
}
const profile = (profileId: string, profileVersion: number) => ({
  profileId,
  profileVersion,
  candidate,
});
const applicationsEnabled = {
  ...config,
  application: { ...config.application, enabled: true },
};

test("scan records frozen eligibility without enqueueing while applications are disabled", async () => {
  const { store } = await freshStore("jobscan-stage4-disabled-");
  await scan(
    config,
    profile("profile-a", 1),
    store,
    new Map([["fixture", adapter(() => baseJob)]]),
  );

  assert.equal(store.listEvaluations()[0]?.decision, "eligible");
  assert.deepEqual(store.listApplications(), []);
  store.close();
});

test("criteria version is stable when set-like criteria are reordered", () => {
  const reordered = {
    ...config.criteria,
    includeTitles: ["Director", "Engineering"],
    countries: ["CA", "US"],
    excludedCompanies: ["Other Corp", "Synthetic Corp"],
  };
  const equivalent = {
    ...config.criteria,
    includeTitles: ["Engineering", "Director"],
    countries: ["US", "CA"],
    excludedCompanies: ["Synthetic Corp", "Other Corp"],
  };

  assert.equal(criteriaVersion(reordered), criteriaVersion(equivalent));
});

// One end-to-end Stage 4 tracer: identity binding, idempotency, and frozen history.
test("scanner freezes profile, criteria, and job identities without mutating prior decisions", async () => {
  const { root, store } = await freshStore("jobscan-stage4-bind-");
  let job = baseJob;
  const registry = new Map([["fixture", adapter(() => job)]]);

  await scan(config, profile("profile-a", 7), store, registry);
  const first = store.listEvaluations();
  const counts = store.durableCounts();
  store.close();

  const reopened = new Store(path.join(root, "jobscan.db"));
  await scan(config, profile("profile-a", 7), reopened, registry);
  assert.deepEqual(reopened.listEvaluations(), first);
  assert.deepEqual(reopened.durableCounts(), counts);

  await scan(config, profile("profile-a", 8), reopened, registry);
  await scan(
    {
      ...config,
      criteria: { ...config.criteria, excludedKeywords: ["clearance"] },
    },
    profile("profile-a", 8),
    reopened,
    registry,
  );
  job = { ...baseJob, description: "Lead distributed systems and platforms." };
  await scan(config, profile("profile-a", 8), reopened, registry);

  const rows = reopened.listEvaluations();
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.map((row) => row.profileVersion),
    [7, 8, 8, 8],
  );
  assert.equal(new Set(rows.map((row) => row.criteriaVersion)).size, 2);
  assert.equal(new Set(rows.map((row) => row.jobContentHash)).size, 2);
  assert.deepEqual(rows[0], first[0]);
  reopened.close();
});

test("fixed-cohort preview is deterministic and cannot enqueue or mutate frozen outcomes", async () => {
  const { store } = await freshStore("jobscan-stage4-preview-");
  await scan(
    config,
    profile("profile-a", 3),
    store,
    new Map([["fixture", adapter(() => baseJob)]]),
  );
  const before = store.durableCounts();
  const frozen = store.listEvaluations();
  const proposed = { ...config.criteria, excludeTitles: ["Director"] };
  const first = previewFixedCohort(
    store,
    frozen.map((row) => row.id),
    proposed,
    candidate,
  );
  const second = previewFixedCohort(
    store,
    frozen.map((row) => row.id),
    proposed,
    candidate,
  );
  assert.deepEqual(second, first);
  assert.equal(first[0]?.decision, "rejected");
  assert.equal(first[0]?.criteriaVersion, criteriaVersion(proposed));
  assert.deepEqual(store.durableCounts(), before);
  assert.deepEqual(store.listEvaluations(), frozen);
  store.close();
});

test("application lineage is cross-profile unique unless an explicit audited override is supplied", async () => {
  const { store } = await freshStore("jobscan-stage4-lineage-");
  const registry = new Map([["fixture", adapter(() => baseJob)]]);
  await scan(applicationsEnabled, profile("profile-a", 1), store, registry);
  await scan(applicationsEnabled, profile("profile-b", 1), store, registry);
  const evaluations = store.listEvaluations();
  assert.equal(store.listApplications().length, 1);
  assert.equal(store.queueEvaluation(evaluations[1]!.id), false);
  assert.equal(
    store.queueEvaluation(evaluations[1]!.id, {
      allowCrossProfileDuplicate: true,
      reason: "synthetic operator-approved second lineage",
    }),
    true,
  );
  assert.equal(store.listApplications().length, 2);
  assert.match(
    store.listApplications()[1]!.overrideReason,
    /operator-approved/,
  );
  store.close();
});

test("overridden application lineages have independent lease and retry lifecycles", async () => {
  const { store } = await freshStore("jobscan-stage4-lifecycle-");
  const registry = new Map([["fixture", adapter(() => baseJob)]]);
  await scan(applicationsEnabled, profile("profile-a", 1), store, registry);
  await scan(applicationsEnabled, profile("profile-b", 1), store, registry);
  const evaluations = store.listEvaluations();
  store.queueEvaluation(evaluations[1]!.id, {
    allowCrossProfileDuplicate: true,
    reason: "synthetic operator-approved second lineage",
  });
  const [profileA, profileB] = store.listApplications();

  const firstA = store.claim("worker-a", 60)!;
  assert.equal(firstA.applicationId, profileA!.id);
  store.heartbeat(firstA.applicationId, firstA.worker, firstA.attemptId, 60);
  store.finish(firstA.applicationId, "blocked", {
    reason: "synthetic profile A block",
    worker: firstA.worker,
    attemptId: firstA.attemptId,
  });
  store.retry(firstA.applicationId);

  const firstB = store.claim(
    "worker-b",
    1,
    new Date("2020-01-01T00:00:00Z"),
  )!;
  assert.equal(firstB.applicationId, profileB!.id);
  assert.equal(
    store.recoverExpired(new Date("2020-01-01T00:00:02Z")),
    1,
  );
  store.retry(firstB.applicationId);

  const secondA = store.claim("worker-a-2", 60)!;
  assert.equal(secondA.applicationId, profileA!.id);
  store.finish(secondA.applicationId, "blocked", {
    reason: "synthetic profile A terminal state",
    worker: secondA.worker,
    attemptId: secondA.attemptId,
  });
  const secondB = store.claim("worker-b-2", 60)!;
  assert.equal(secondB.applicationId, profileB!.id);
  store.finish(secondB.applicationId, "needs_human", {
    reason: "synthetic profile B checkpoint",
    worker: secondB.worker,
    attemptId: secondB.attemptId,
  });

  assert.deepEqual(
    store.listApplications().map((application) => application.status),
    ["blocked", "needs_human"],
  );
  store.close();
});

test("v0.1 evaluations and applications migrate transactionally with bound synthetic legacy identity", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage4-migrate-"));
  const file = path.join(root, "jobscan.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE jobs(id TEXT PRIMARY KEY,provider TEXT NOT NULL,source_key TEXT NOT NULL,title TEXT NOT NULL,company TEXT NOT NULL,canonical_url TEXT NOT NULL,requisition TEXT,description TEXT NOT NULL,locations_json TEXT NOT NULL,posted_at TEXT,compensation_json TEXT,active INTEGER NOT NULL DEFAULT 1,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL);
    CREATE TABLE evaluations(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,criteria_version TEXT NOT NULL,decision TEXT NOT NULL,reasons_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE applications(job_id TEXT PRIMARY KEY,status TEXT NOT NULL,worker TEXT,lease_until TEXT,attempt_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,evidence_path TEXT,reason TEXT,updated_at TEXT NOT NULL,submitted_at TEXT);
    CREATE TABLE events(id INTEGER PRIMARY KEY,job_id TEXT,type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE source_health(source_key TEXT PRIMARY KEY,provider TEXT NOT NULL,status TEXT NOT NULL,row_count INTEGER NOT NULL DEFAULT 0,latency_ms INTEGER NOT NULL DEFAULT 0,warning TEXT,last_success TEXT,updated_at TEXT NOT NULL);
  `);
  const now = new Date().toISOString();
  legacy
    .prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      baseJob.id,
      baseJob.provider,
      baseJob.sourceKey,
      baseJob.title,
      baseJob.company,
      baseJob.canonicalUrl,
      baseJob.requisition,
      baseJob.description,
      JSON.stringify(baseJob.locations),
      baseJob.postedAt,
      null,
      1,
      now,
      now,
    );
  legacy
    .prepare("INSERT INTO evaluations VALUES(NULL,?,?,?,?,?)")
    .run(baseJob.id, "legacy-criteria", "eligible", "[]", now);
  legacy
    .prepare(
      "INSERT INTO applications(job_id,status,updated_at) VALUES(?,'queued',?)",
    )
    .run(baseJob.id, now);
  legacy.close();

  const migrated = new Store(file);
  const evaluation = migrated.listEvaluations()[0]!;
  assert.equal(evaluation.profileId, "legacy-v0.1");
  assert.equal(evaluation.profileVersion, 1);
  assert.equal(evaluation.jobContentHash, jobContentHash(baseJob));
  assert.equal(migrated.listApplications()[0]?.profileId, "legacy-v0.1");
  const version = migrated.raw().prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  assert.ok(version.user_version >= 4);
  migrated.close();

  const bytes = createHash("sha256")
    .update(JSON.stringify(evaluation))
    .digest("hex");
  const reopened = new Store(file);
  assert.equal(
    createHash("sha256")
      .update(JSON.stringify(reopened.listEvaluations()[0]))
      .digest("hex"),
    bytes,
  );
  reopened.close();
});

test("failed v0.1 identity migration rolls back the complete legacy database", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "jobscan-stage4-migrate-rollback-"),
  );
  const file = path.join(root, "jobscan.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE jobs(id TEXT PRIMARY KEY,provider TEXT NOT NULL,source_key TEXT NOT NULL,title TEXT NOT NULL,company TEXT NOT NULL,canonical_url TEXT NOT NULL,requisition TEXT,description TEXT NOT NULL,locations_json TEXT NOT NULL,posted_at TEXT,compensation_json TEXT,active INTEGER NOT NULL DEFAULT 1,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL);
    CREATE TABLE evaluations(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,criteria_version TEXT NOT NULL,decision TEXT NOT NULL,reasons_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE applications(job_id TEXT PRIMARY KEY,status TEXT NOT NULL,worker TEXT,lease_until TEXT,attempt_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,evidence_path TEXT,reason TEXT,updated_at TEXT NOT NULL,submitted_at TEXT);
    CREATE TABLE events(id INTEGER PRIMARY KEY,job_id TEXT,type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE source_health(source_key TEXT PRIMARY KEY,provider TEXT NOT NULL,status TEXT NOT NULL,row_count INTEGER NOT NULL DEFAULT 0,latency_ms INTEGER NOT NULL DEFAULT 0,warning TEXT,last_success TEXT,updated_at TEXT NOT NULL);
    INSERT INTO evaluations VALUES(41,'missing:synthetic','criteria-v1','rejected','["missing synthetic job"]','2026-12-01T00:00:00.000Z');
    INSERT INTO applications(job_id,status,attempts,reason,updated_at) VALUES('missing:synthetic','blocked',3,'synthetic blocker','2026-12-02T00:00:00.000Z');
    INSERT INTO source_health VALUES('synthetic-source','fixture','failed',0,17,'synthetic partial failure',NULL,'2026-12-03T00:00:00.000Z');
  `);
  legacy.close();

  assert.throws(() => new Store(file));

  const original = new DatabaseSync(file);
  assert.deepEqual(
    original
      .prepare("PRAGMA table_info(evaluations)")
      .all()
      .map((column: any) => column.name),
    [
      "id",
      "job_id",
      "criteria_version",
      "decision",
      "reasons_json",
      "created_at",
    ],
  );
  assert.deepEqual(
    original
      .prepare("SELECT * FROM evaluations")
      .all()
      .map((row) => ({ ...row })),
    [
      {
        id: 41,
        job_id: "missing:synthetic",
        criteria_version: "criteria-v1",
        decision: "rejected",
        reasons_json: '["missing synthetic job"]',
        created_at: "2026-12-01T00:00:00.000Z",
      },
    ],
  );
  assert.equal(
    (original.prepare("SELECT count(*) AS n FROM applications").get() as any).n,
    1,
  );
  assert.equal(
    (original.prepare("SELECT warning FROM source_health").get() as any)
      .warning,
    "synthetic partial failure",
  );
  original.close();
});
