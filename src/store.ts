import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { NormalizedJob } from "./sources.js";
import {
  validateReceipt,
  type ApplicationReceipt,
  type ReceiptIdentity,
} from "./application/receipts.js";
export type ApplicationStatus =
  | "queued"
  | "applying"
  | "challenge_retry"
  | "submitted"
  | "blocked_missing_fact"
  | "automation_blocked"
  | "failed_retryable"
  | "failed_terminal"
  | "needs_human"
  | "blocked"
  | "submission_uncertain";
export const ApplicationStatusSchema = z.enum([
  "queued",
  "applying",
  "challenge_retry",
  "submitted",
  "blocked_missing_fact",
  "automation_blocked",
  "failed_retryable",
  "failed_terminal",
  "needs_human",
  "blocked",
  "submission_uncertain",
]);
const ReceiptSchema = z
  .object({
    jobId: z.string().min(1),
    company: z.string().min(1),
    requisition: z.string().optional(),
    canonicalUrl: z.url(),
    attemptId: z.string().uuid(),
    confirmation: z.string().min(1).optional(),
    portalStatus: z.string().min(1).optional(),
  })
  .refine((value) => value.confirmation || value.portalStatus, {
    message: "receipt evidence lacks authoritative confirmation",
  });
export class Store {
  private db: DatabaseSync;
  private reconciliationWriteAuthorized = false;
  private receiptWriteAuthorized = false;
  constructor(
    public file: string,
    options: { readOnly?: boolean } = {},
  ) {
    if (options.readOnly) {
      const immutable = pathToFileURL(file);
      immutable.searchParams.set("immutable", "1");
      this.db = new DatabaseSync(immutable, { readOnly: true });
      this.db.exec("PRAGMA foreign_keys=ON");
      return;
    }
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.function(
      "jobscan_reconciliation_write_authorized",
      () => (this.reconciliationWriteAuthorized ? 1 : 0),
    );
    this.db.function("jobscan_receipt_write_authorized", () =>
      this.receiptWriteAuthorized ? 1 : 0,
    );
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,provider TEXT NOT NULL,source_key TEXT NOT NULL,title TEXT NOT NULL,company TEXT NOT NULL,canonical_url TEXT NOT NULL,requisition TEXT,description TEXT NOT NULL,locations_json TEXT NOT NULL,posted_at TEXT,compensation_json TEXT,active INTEGER NOT NULL DEFAULT 1,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evaluations(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,profile_id TEXT NOT NULL,profile_version INTEGER NOT NULL,criteria_version TEXT NOT NULL,job_content_hash TEXT NOT NULL,job_snapshot_json TEXT NOT NULL,decision TEXT NOT NULL,reasons_json TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS applications(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,evaluation_id INTEGER,profile_id TEXT NOT NULL,profile_version INTEGER NOT NULL,status TEXT NOT NULL,worker TEXT,lease_until TEXT,attempt_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,evidence_path TEXT,reason TEXT,override_reason TEXT,updated_at TEXT NOT NULL,submitted_at TEXT);
CREATE TABLE IF NOT EXISTS application_attempts(attempt_id TEXT PRIMARY KEY,application_id INTEGER NOT NULL,job_id TEXT NOT NULL,applicant_id TEXT NOT NULL,profile_id TEXT NOT NULL,profile_version INTEGER NOT NULL,workflow TEXT NOT NULL,job_content_hash TEXT NOT NULL,evaluation_id INTEGER NOT NULL,resume_hash TEXT NOT NULL,audit_hash TEXT NOT NULL,status TEXT NOT NULL,worker TEXT NOT NULL,lease_until TEXT NOT NULL,heartbeat_at TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,reason TEXT,FOREIGN KEY(application_id) REFERENCES applications(id));
CREATE TABLE IF NOT EXISTS application_receipts(id INTEGER PRIMARY KEY,attempt_id TEXT NOT NULL UNIQUE,application_id INTEGER NOT NULL,receipt_hash TEXT NOT NULL UNIQUE,receipt_json TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(attempt_id) REFERENCES application_attempts(attempt_id));
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,job_id TEXT,type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS source_health(source_key TEXT PRIMARY KEY,provider TEXT NOT NULL,status TEXT NOT NULL,row_count INTEGER NOT NULL DEFAULT 0,latency_ms INTEGER NOT NULL DEFAULT 0,warning TEXT,last_success TEXT,updated_at TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are immutable'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events are immutable'); END;`);
    this.ensureSchema();
  }
  private ensureSchema() {
    const columns = (table: string) =>
      (
        this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
          name: string;
        }>
      ).map((column) => column.name);
    const legacyEvaluations = !columns("evaluations").includes("profile_id");
    const legacyApplications = !columns("applications").includes("id");
    const legacyAttempts =
      columns("application_attempts").length > 0 &&
      !columns("application_attempts").includes("heartbeat_at");
    const unboundAttempts =
      columns("application_attempts").length > 0 &&
      !columns("application_attempts").includes("applicant_id");
    if (legacyEvaluations || legacyApplications) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (legacyEvaluations) this.migrateLegacyEvaluations();
        if (legacyApplications) this.migrateLegacyApplications();
        this.finalizeSchema();
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      return;
    }
    if (legacyAttempts) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(
          "ALTER TABLE application_attempts ADD COLUMN heartbeat_at TEXT; UPDATE application_attempts SET heartbeat_at=started_at WHERE heartbeat_at IS NULL",
        );
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    if (unboundAttempts) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(`
ALTER TABLE application_attempts ADD COLUMN applicant_id TEXT;
ALTER TABLE application_attempts ADD COLUMN workflow TEXT;
ALTER TABLE application_attempts ADD COLUMN job_content_hash TEXT;
UPDATE application_attempts SET
  applicant_id=profile_id,
  workflow=COALESCE((SELECT provider FROM jobs WHERE jobs.id=application_attempts.job_id),'legacy'),
  job_content_hash=COALESCE((SELECT job_content_hash FROM evaluations WHERE evaluations.id=application_attempts.evaluation_id),lower(hex(randomblob(32))));`);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    this.finalizeSchema();
  }
  private finalizeSchema() {
    this.db.exec(`
DROP INDEX IF EXISTS evaluations_job_criteria_unique;
CREATE UNIQUE INDEX IF NOT EXISTS evaluations_frozen_identity_unique
ON evaluations(job_id,profile_id,profile_version,criteria_version,job_content_hash);
CREATE UNIQUE INDEX IF NOT EXISTS applications_evaluation_unique
ON applications(evaluation_id) WHERE evaluation_id IS NOT NULL;
DROP TRIGGER IF EXISTS applications_legal_transition;
CREATE TRIGGER applications_legal_transition BEFORE UPDATE OF status ON applications
WHEN NOT (
  (OLD.status='queued' AND NEW.status='applying') OR
  (OLD.status='applying' AND NEW.status IN ('challenge_retry','submitted','blocked_missing_fact','automation_blocked','failed_retryable','failed_terminal','needs_human','blocked','submission_uncertain')) OR
  (OLD.status='challenge_retry' AND NEW.status IN ('applying','automation_blocked')) OR
  (OLD.status IN ('blocked_missing_fact','automation_blocked','failed_retryable','needs_human','blocked','submission_uncertain') AND NEW.status='queued') OR
  (OLD.status='submission_uncertain' AND NEW.status='submitted')
)
BEGIN SELECT RAISE(ABORT,'invalid application transition'); END;
DROP TRIGGER IF EXISTS applications_uncertain_retry_requires_reconciliation;
CREATE TRIGGER applications_uncertain_retry_requires_reconciliation BEFORE UPDATE OF status ON applications
WHEN OLD.status='submission_uncertain' AND NEW.status='queued' AND jobscan_reconciliation_write_authorized()<>1
BEGIN SELECT RAISE(ABORT,'submission uncertain requires reconciliation before retry'); END;
DROP TRIGGER IF EXISTS applications_submitted_requires_receipt;
CREATE TRIGGER applications_submitted_requires_receipt BEFORE UPDATE OF status ON applications WHEN NEW.status='submitted' AND NOT EXISTS(SELECT 1 FROM application_receipts r WHERE r.application_id=NEW.id AND r.attempt_id=(SELECT attempt_id FROM applications WHERE id=NEW.id)) BEGIN SELECT RAISE(ABORT,'submitted requires validated receipt'); END;
DROP TRIGGER IF EXISTS attempts_legal_transition;
CREATE TRIGGER attempts_legal_transition BEFORE UPDATE OF status ON application_attempts
WHEN NOT (
  (OLD.status='applying' AND NEW.status IN ('challenge_retry','submitted','blocked_missing_fact','automation_blocked','failed_retryable','failed_terminal','needs_human','blocked','submission_uncertain')) OR
  (OLD.status='challenge_retry' AND NEW.status IN ('applying','automation_blocked')) OR
  (OLD.status='submission_uncertain' AND NEW.status IN ('submitted','failed_retryable'))
)
BEGIN SELECT RAISE(ABORT,'invalid application attempt transition'); END;
DROP TRIGGER IF EXISTS attempts_submitted_requires_receipt;
CREATE TRIGGER attempts_submitted_requires_receipt BEFORE UPDATE OF status ON application_attempts WHEN NEW.status='submitted' AND NOT EXISTS(SELECT 1 FROM application_receipts r WHERE r.application_id=NEW.application_id AND r.attempt_id=NEW.attempt_id) BEGIN SELECT RAISE(ABORT,'submitted attempt requires validated receipt'); END;
DROP TRIGGER IF EXISTS receipts_insert_requires_validated_writer;
CREATE TRIGGER receipts_insert_requires_validated_writer BEFORE INSERT ON application_receipts WHEN jobscan_receipt_write_authorized()<>1 BEGIN SELECT RAISE(ABORT,'receipt insert requires validated receipt writer'); END;
CREATE TRIGGER IF NOT EXISTS attempts_no_delete BEFORE DELETE ON application_attempts BEGIN SELECT RAISE(ABORT,'application attempts are immutable history'); END;
CREATE TRIGGER IF NOT EXISTS receipts_no_update BEFORE UPDATE ON application_receipts BEGIN SELECT RAISE(ABORT,'application receipts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS receipts_no_delete BEFORE DELETE ON application_receipts BEGIN SELECT RAISE(ABORT,'application receipts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS evaluations_no_update BEFORE UPDATE ON evaluations BEGIN SELECT RAISE(ABORT,'evaluations are immutable'); END;
CREATE TRIGGER IF NOT EXISTS evaluations_no_delete BEFORE DELETE ON evaluations BEGIN SELECT RAISE(ABORT,'evaluations are immutable'); END;
PRAGMA user_version=7;
`);
  }
  private migrateLegacyEvaluations() {
    const orphan = this.db
      .prepare(
        "SELECT e.id FROM evaluations e LEFT JOIN jobs j ON j.id=e.job_id WHERE j.id IS NULL LIMIT 1",
      )
      .get() as { id: number } | undefined;
    if (orphan)
      throw new Error(
        `cannot migrate legacy evaluation ${orphan.id}: job record is missing`,
      );
    const rows = this.db
      .prepare(
        "SELECT e.id AS evaluation_id,e.job_id,e.criteria_version,e.decision,e.reasons_json,e.created_at AS evaluation_created_at,j.* FROM evaluations e JOIN jobs j ON j.id=e.job_id ORDER BY e.id",
      )
      .all() as any[];
    this.db.exec(`ALTER TABLE evaluations RENAME TO evaluations_v01;
CREATE TABLE evaluations(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,profile_id TEXT NOT NULL,profile_version INTEGER NOT NULL,criteria_version TEXT NOT NULL,job_content_hash TEXT NOT NULL,job_snapshot_json TEXT NOT NULL,decision TEXT NOT NULL,reasons_json TEXT NOT NULL,created_at TEXT NOT NULL);`);
    const insert = this.db.prepare(
      "INSERT INTO evaluations VALUES(?,?,?,?,?,?,?,?,?,?)",
    );
    for (const row of rows) {
      const job = this.jobFromRow(row);
      const snapshot = this.jobSnapshot(job);
      insert.run(
        row.evaluation_id,
        row.job_id,
        "legacy-v0.1",
        1,
        row.criteria_version,
        this.contentHash({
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
        }),
        JSON.stringify(snapshot),
        row.decision,
        row.reasons_json,
        row.evaluation_created_at,
      );
    }
    this.db.exec("DROP TABLE evaluations_v01");
  }
  private migrateLegacyApplications() {
    this.db.exec(`ALTER TABLE applications RENAME TO applications_v01;
CREATE TABLE applications(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,evaluation_id INTEGER,profile_id TEXT NOT NULL,profile_version INTEGER NOT NULL,status TEXT NOT NULL,worker TEXT,lease_until TEXT,attempt_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,evidence_path TEXT,reason TEXT,override_reason TEXT,updated_at TEXT NOT NULL,submitted_at TEXT);
INSERT INTO applications(job_id,evaluation_id,profile_id,profile_version,status,worker,lease_until,attempt_id,attempts,evidence_path,reason,updated_at,submitted_at)
SELECT a.job_id,e.id,COALESCE(e.profile_id,'legacy-v0.1'),COALESCE(e.profile_version,1),a.status,a.worker,a.lease_until,a.attempt_id,a.attempts,a.evidence_path,a.reason,a.updated_at,a.submitted_at
FROM applications_v01 a LEFT JOIN evaluations e ON e.id=(SELECT MIN(id) FROM evaluations WHERE job_id=a.job_id);
DROP TABLE applications_v01;`);
  }
  raw() {
    return this.db;
  }
  close() {
    this.db.close();
  }
  private now(d = new Date()) {
    return d.toISOString();
  }
  private jobSnapshot(job: NormalizedJob) {
    return {
      id: job.id,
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
    };
  }
  private jobFromRow(row: any): NormalizedJob {
    return {
      id: String(row.job_id ?? row.id),
      provider: String(row.provider),
      sourceKey: String(row.source_key),
      title: String(row.title),
      company: String(row.company),
      canonicalUrl: String(row.canonical_url),
      requisition: row.requisition ?? undefined,
      description: String(row.description),
      locations: JSON.parse(row.locations_json),
      postedAt: row.posted_at ?? undefined,
      compensation: row.compensation_json
        ? JSON.parse(row.compensation_json)
        : undefined,
      active: row.active !== 0,
    };
  }
  private contentHash(value: unknown) {
    const stable = (item: unknown): string => {
      if (Array.isArray(item)) return `[${item.map(stable).join(",")}]`;
      if (item && typeof item === "object")
        return `{${Object.entries(item as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`)
          .join(",")}}`;
      return JSON.stringify(item);
    };
    return createHash("sha256").update(stable(value)).digest("hex");
  }
  private event(
    jobId: string | null,
    type: string,
    payload: unknown = {},
    createdAt = new Date(),
  ) {
    this.db
      .prepare(
        "INSERT INTO events(job_id,type,payload_json,created_at) VALUES(?,?,?,?)",
      )
      .run(jobId, type, JSON.stringify(payload), this.now(createdAt));
  }
  private assertApplicationTransition(
    applicationId: number,
    status: ApplicationStatus,
    worker?: string,
    attemptId?: string,
    now = new Date(),
  ) {
    const row = this.db
      .prepare(
        "SELECT job_id,status,worker,lease_until,attempt_id FROM applications WHERE id=?",
      )
      .get(applicationId) as
      | {
          job_id: string;
          status: ApplicationStatus;
          worker: string | null;
          lease_until: string | null;
          attempt_id: string | null;
        }
      | undefined;
    if (!row) throw new Error("application not found");
    const allowed: Record<ApplicationStatus, ApplicationStatus[]> = {
      queued: ["applying"],
      applying: [
        "challenge_retry",
        "submitted",
        "blocked_missing_fact",
        "automation_blocked",
        "failed_retryable",
        "failed_terminal",
        "needs_human",
        "blocked",
        "submission_uncertain",
      ],
      challenge_retry: ["applying", "automation_blocked"],
      submitted: [],
      blocked_missing_fact: ["queued"],
      automation_blocked: ["queued"],
      failed_retryable: ["queued"],
      failed_terminal: [],
      needs_human: ["queued"],
      blocked: ["queued"],
      submission_uncertain: ["queued", "submitted"],
    };
    if (!allowed[row.status].includes(status))
      throw new Error(
        `invalid application transition ${row.status} -> ${status}`,
      );
    if (row.status === "applying") {
      if (!worker || row.worker !== worker)
        throw new Error("worker does not own active lease");
      if (!attemptId || row.attempt_id !== attemptId)
        throw new Error("attempt does not own active lease");
      if (!row.lease_until || row.lease_until <= now.toISOString())
        throw new Error("active lease has expired");
    }
    return row;
  }
  upsertJob(j: NormalizedJob) {
    const n = this.now();
    const existing = this.getJob(j.id);
    if (
      existing &&
      JSON.stringify(this.jobSnapshot(existing)) ===
        JSON.stringify(this.jobSnapshot(j))
    )
      return false;
    const result = this.db
      .prepare(
        `INSERT INTO jobs(id,provider,source_key,title,company,canonical_url,requisition,description,locations_json,posted_at,compensation_json,active,first_seen,last_seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,company=excluded.company,canonical_url=excluded.canonical_url,requisition=excluded.requisition,description=excluded.description,locations_json=excluded.locations_json,posted_at=excluded.posted_at,compensation_json=excluded.compensation_json,active=excluded.active,last_seen=excluded.last_seen`,
      )
      .run(
        j.id,
        j.provider,
        j.sourceKey,
        j.title,
        j.company,
        j.canonicalUrl,
        j.requisition ?? null,
        j.description,
        JSON.stringify(j.locations),
        j.postedAt ?? null,
        j.compensation ? JSON.stringify(j.compensation) : null,
        j.active === false ? 0 : 1,
        n,
        n,
      );
    this.event(j.id, "job.upserted");
    return result.changes > 0;
  }
  getJob(id: string) {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as any;
    return r
      ? {
          ...r,
          canonicalUrl: r.canonical_url,
          sourceKey: r.source_key,
          description: r.description,
          postedAt: r.posted_at ?? undefined,
          active: r.active !== 0,
          locations: JSON.parse(r.locations_json),
          compensation: r.compensation_json
            ? JSON.parse(r.compensation_json)
            : undefined,
        }
      : undefined;
  }
  recordEvaluation(input: {
    job: NormalizedJob;
    profileId: string;
    profileVersion: number;
    criteriaVersion: string;
    jobContentHash: string;
    decision: string;
    reasons: unknown[];
  }): { id: number; inserted: boolean };
  recordEvaluation(
    jobId: string,
    version: string,
    decision: string,
    reasons: unknown[],
  ): { id: number; inserted: boolean };
  recordEvaluation(
    input:
      | string
      | {
          job: NormalizedJob;
          profileId: string;
          profileVersion: number;
          criteriaVersion: string;
          jobContentHash: string;
          decision: string;
          reasons: unknown[];
        },
    version?: string,
    decision?: string,
    reasons?: unknown[],
  ) {
    const job = typeof input === "string" ? this.getJob(input) : input.job;
    if (!job) throw new Error("job not found");
    const value =
      typeof input === "string"
        ? {
            job,
            profileId: "legacy-v0.1",
            profileVersion: 1,
            criteriaVersion: version!,
            jobContentHash: this.contentHash(this.jobSnapshot(job)),
            decision: decision!,
            reasons: reasons!,
          }
        : input;
    const result = this.db
      .prepare(
        "INSERT INTO evaluations(job_id,profile_id,profile_version,criteria_version,job_content_hash,job_snapshot_json,decision,reasons_json,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id,profile_id,profile_version,criteria_version,job_content_hash) DO NOTHING",
      )
      .run(
        value.job.id,
        value.profileId,
        value.profileVersion,
        value.criteriaVersion,
        value.jobContentHash,
        JSON.stringify(this.jobSnapshot(value.job)),
        value.decision,
        JSON.stringify(value.reasons),
        this.now(),
      );
    if (result.changes)
      this.event(value.job.id, "job.evaluated", {
        decision: value.decision,
        criteriaVersion: value.criteriaVersion,
        profileId: value.profileId,
        profileVersion: value.profileVersion,
        jobContentHash: value.jobContentHash,
        reasons: value.reasons,
      });
    const row = this.db
      .prepare(
        "SELECT id FROM evaluations WHERE job_id=? AND profile_id=? AND profile_version=? AND criteria_version=? AND job_content_hash=?",
      )
      .get(
        value.job.id,
        value.profileId,
        value.profileVersion,
        value.criteriaVersion,
        value.jobContentHash,
      ) as { id: number };
    return { id: row.id, inserted: result.changes === 1 };
  }
  queue(jobId: string) {
    let evaluation = this.db
      .prepare(
        "SELECT id FROM evaluations WHERE job_id=? ORDER BY id DESC LIMIT 1",
      )
      .get(jobId) as { id: number } | undefined;
    if (!evaluation) {
      const job = this.getJob(jobId);
      if (!job) throw new Error("job not found");
      evaluation = this.recordEvaluation(
        jobId,
        "legacy-unbound",
        "eligible",
        [],
      );
    }
    return this.queueEvaluation(evaluation.id);
  }
  queueEvaluation(
    evaluationId: number,
    override?: {
      allowCrossProfileDuplicate: true;
      reason: string;
    },
  ) {
    const n = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const evaluation = this.db
        .prepare(
          "SELECT id,job_id,profile_id,profile_version,decision FROM evaluations WHERE id=?",
        )
        .get(evaluationId) as
        | {
            id: number;
            job_id: string;
            profile_id: string;
            profile_version: number;
            decision: string;
          }
        | undefined;
      if (!evaluation) throw new Error("evaluation not found");
      if (evaluation.decision !== "eligible")
        throw new Error("only eligible evaluations may be queued");
      if (override && !override.reason.trim())
        throw new Error("cross-profile override requires an audit reason");
      const active = this.db
        .prepare(
          "SELECT id FROM applications WHERE job_id=? AND status IN ('queued','applying','submitted','needs_human','submission_uncertain') LIMIT 1",
        )
        .get(evaluation.job_id);
      if (active && !override?.allowCrossProfileDuplicate) {
        this.db.exec("COMMIT");
        return false;
      }
      const result = this.db
        .prepare(
          "INSERT OR IGNORE INTO applications(job_id,evaluation_id,profile_id,profile_version,status,override_reason,updated_at) VALUES(?,?,?,?,'queued',?,?)",
        )
        .run(
          evaluation.job_id,
          evaluation.id,
          evaluation.profile_id,
          evaluation.profile_version,
          override?.reason ?? null,
          n,
        );
      if (result.changes)
        this.event(evaluation.job_id, "application.queued", {
          evaluationId,
          profileId: evaluation.profile_id,
          profileVersion: evaluation.profile_version,
          crossProfileOverride: override?.reason,
        });
      this.db.exec("COMMIT");
      return result.changes === 1;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  claim(worker: string, leaseSeconds: number, now = new Date()) {
    if (!worker.trim()) throw new Error("worker is required");
    if (!Number.isInteger(leaseSeconds) || leaseSeconds <= 0)
      throw new Error("lease seconds must be a positive integer");
    const until = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    const attemptId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT id,job_id FROM applications WHERE status='queued' ORDER BY updated_at,id LIMIT 1",
        )
        .get() as any;
      if (!row) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const x = this.db
        .prepare(
          "UPDATE applications SET status='applying',worker=?,lease_until=?,attempt_id=?,attempts=attempts+1,updated_at=? WHERE id=? AND status='queued'",
        )
        .run(worker, until, attemptId, this.now(now), row.id);
      if (!x.changes) {
        this.db.exec("ROLLBACK");
        return undefined;
      }
      this.event(row.job_id, "application.claimed", {
        worker,
        until,
        attemptId,
      });
      this.db.exec("COMMIT");
      return {
        applicationId: Number(row.id),
        jobId: String(row.job_id),
        worker,
        leaseUntil: until,
        attemptId,
      };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  claimAttempt(input: {
    worker: string;
    leaseSeconds: number;
    applicantId: string;
    workflow: string;
    resumeHash: string;
    auditHash: string;
    now?: Date;
  }) {
    if (!input.worker.trim()) throw new Error("worker is required");
    if (!input.applicantId.trim()) throw new Error("applicant id is required");
    if (!input.workflow.trim()) throw new Error("workflow is required");
    if (!Number.isInteger(input.leaseSeconds) || input.leaseSeconds <= 0)
      throw new Error("lease seconds must be a positive integer");
    if (!/^[a-f0-9]{64}$/.test(input.resumeHash))
      throw new Error("invalid resume hash");
    if (!/^[a-f0-9]{64}$/.test(input.auditHash))
      throw new Error("invalid audit hash");

    const now = input.now ?? new Date();
    const until = new Date(
      now.getTime() + input.leaseSeconds * 1000,
    ).toISOString();
    const attemptId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT a.id,a.job_id,a.evaluation_id,a.profile_id,a.profile_version,e.job_content_hash FROM applications a JOIN evaluations e ON e.id=a.evaluation_id WHERE a.status='queued' ORDER BY a.updated_at,a.id LIMIT 1",
        )
        .get() as any;
      if (!row) {
        this.db.exec("COMMIT");
        return undefined;
      }

      const updated = this.db
        .prepare(
          "UPDATE applications SET status='applying',worker=?,lease_until=?,attempt_id=?,attempts=attempts+1,updated_at=? WHERE id=? AND status='queued'",
        )
        .run(input.worker, until, attemptId, this.now(now), row.id);
      if (!updated.changes) throw new Error("application claim changed");
      this.db
        .prepare(
          "INSERT INTO application_attempts(attempt_id,application_id,job_id,applicant_id,profile_id,profile_version,workflow,job_content_hash,evaluation_id,resume_hash,audit_hash,status,worker,lease_until,heartbeat_at,started_at,finished_at,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          attemptId,
          row.id,
          row.job_id,
          input.applicantId,
          row.profile_id,
          row.profile_version,
          input.workflow,
          row.job_content_hash,
          row.evaluation_id,
          input.resumeHash,
          input.auditHash,
          "applying",
          input.worker,
          until,
          this.now(now),
          this.now(now),
          null,
          null,
        );
      this.event(row.job_id, "application.claimed", {
        worker: input.worker,
        until,
        attemptId,
      });
      this.db.exec("COMMIT");
      return {
        applicationId: Number(row.id),
        jobId: String(row.job_id),
        profileId: String(row.profile_id),
        profileVersion: Number(row.profile_version),
        jobContentHash: String(row.job_content_hash),
        worker: input.worker,
        leaseUntil: until,
        attemptId,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  heartbeat(
    applicationId: number,
    worker: string,
    attemptId: string,
    leaseSeconds = 300,
  ) {
    const now = new Date();
    const until = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    const x = this.db
      .prepare(
        "UPDATE applications SET lease_until=?,updated_at=? WHERE id=? AND worker=? AND attempt_id=? AND status='applying' AND lease_until>?",
      )
      .run(
        until,
        this.now(now),
        applicationId,
        worker,
        attemptId,
        this.now(now),
      );
    if (!x.changes) throw new Error("active lease not found");
    this.db
      .prepare(
        "UPDATE application_attempts SET lease_until=? WHERE attempt_id=? AND worker=? AND status='applying'",
      )
      .run(until, attemptId, worker);
    const application = this.db
      .prepare("SELECT job_id FROM applications WHERE id=?")
      .get(applicationId) as { job_id: string };
    this.event(application.job_id, "application.heartbeat", {
      applicationId,
      worker,
      attemptId,
    });
  }
  heartbeatAttempt(input: {
    applicationId: number;
    worker: string;
    attemptId: string;
    leaseSeconds: number;
    now?: Date;
  }) {
    if (!Number.isInteger(input.leaseSeconds) || input.leaseSeconds <= 0)
      throw new Error("lease seconds must be a positive integer");
    const now = input.now ?? new Date();
    const current = this.now(now);
    const until = this.now(new Date(now.getTime() + input.leaseSeconds * 1000));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const application = this.db
        .prepare(
          "UPDATE applications SET lease_until=?,updated_at=? WHERE id=? AND worker=? AND attempt_id=? AND status='applying' AND lease_until>?",
        )
        .run(
          until,
          current,
          input.applicationId,
          input.worker,
          input.attemptId,
          current,
        );
      if (!application.changes) throw new Error("active lease not found");
      const attempt = this.db
        .prepare(
          "UPDATE application_attempts SET lease_until=?,heartbeat_at=? WHERE application_id=? AND attempt_id=? AND worker=? AND status='applying' AND lease_until>?",
        )
        .run(
          until,
          current,
          input.applicationId,
          input.attemptId,
          input.worker,
          current,
        );
      if (!attempt.changes) throw new Error("active attempt lease not found");
      const row = this.db
        .prepare("SELECT job_id FROM applications WHERE id=?")
        .get(input.applicationId) as { job_id: string };
      this.event(row.job_id, "application.heartbeat", {
        applicationId: input.applicationId,
        worker: input.worker,
        attemptId: input.attemptId,
        until,
      });
      this.db.exec("COMMIT");
      return until;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  finish(
    applicationId: number,
    status: ApplicationStatus,
    o: {
      evidencePath?: string;
      reason?: string;
      worker?: string;
      attemptId?: string;
    },
    now = new Date(),
  ) {
    ApplicationStatusSchema.parse(status);
    if (status === "queued" || status === "applying")
      throw new Error("terminal callback status required");
    const application = this.assertApplicationTransition(
      applicationId,
      status,
      o.worker,
      o.attemptId,
      now,
    );
    const jobId = application.job_id;
    if (status === "submitted") {
      if (!o.evidencePath || !existsSync(o.evidencePath))
        throw new Error("submitted requires receipt evidence");
      const data = ReceiptSchema.parse(
        JSON.parse(readFileSync(o.evidencePath, "utf8")),
      );
      const job = this.getJob(jobId);
      if (
        !job ||
        data.jobId !== jobId ||
        data.company !== job.company ||
        data.canonicalUrl !== job.canonicalUrl ||
        data.requisition !== job.requisition ||
        data.attemptId !== o.attemptId
      )
        throw new Error(
          "receipt evidence does not match claimed job and attempt",
        );
    }
    const n = this.now(now);
    const ownsTransaction = !this.db.isTransaction;
    if (ownsTransaction) this.db.exec("BEGIN IMMEDIATE");
    try {
      const x = this.db
        .prepare(
          "UPDATE applications SET status=?,evidence_path=?,reason=?,lease_until=NULL,worker=NULL,attempt_id=NULL,updated_at=?,submitted_at=? WHERE id=? AND status='applying' AND worker=? AND attempt_id=? AND lease_until>?",
        )
        .run(
          status,
          o.evidencePath ?? null,
          o.reason ?? null,
          n,
          status === "submitted" ? n : null,
          applicationId,
          o.worker!,
          o.attemptId!,
          n,
        );
      if (!x.changes) throw new Error("active application lease changed");
      this.event(jobId, `application.${status}`, {
        applicationId,
        evidencePath: o.evidencePath,
        reason: o.reason,
        worker: o.worker,
        attemptId: o.attemptId,
      });
      if (ownsTransaction) this.db.exec("COMMIT");
    } catch (error) {
      if (ownsTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  finishAttempt(
    applicationId: number,
    status: Exclude<ApplicationStatus, "queued" | "applying" | "submitted">,
    o: { reason?: string; worker: string; attemptId: string },
    now = new Date(),
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.finish(applicationId, status, o, now);
      const attempt = this.db
        .prepare(
          "UPDATE application_attempts SET status=?,finished_at=?,reason=? WHERE application_id=? AND attempt_id=? AND worker=? AND status='applying'",
        )
        .run(
          status,
          this.now(now),
          o.reason ?? null,
          applicationId,
          o.attemptId,
          o.worker,
        );
      if (!attempt.changes)
        throw new Error("active application attempt changed");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private validateAttemptReceipt(input: {
    applicationId: number;
    attemptId: string;
    receipt: unknown;
    receiptHash: string;
  }): { receipt: ApplicationReceipt; receiptHash: string } {
    const binding = this.db
      .prepare(
        `SELECT
          a.job_id,a.applicant_id,a.profile_id,a.profile_version,a.workflow,
          a.job_content_hash,a.resume_hash,a.audit_hash,
          j.company,j.title,j.requisition,j.canonical_url
        FROM application_attempts a
        JOIN jobs j ON j.id=a.job_id
        WHERE a.application_id=? AND a.attempt_id=?`,
      )
      .get(input.applicationId, input.attemptId) as
      | {
          job_id: string;
          applicant_id: string;
          profile_id: string;
          profile_version: number;
          workflow: string;
          job_content_hash: string;
          resume_hash: string;
          audit_hash: string;
          company: string;
          title: string;
          requisition: string | null;
          canonical_url: string;
        }
      | undefined;
    if (!binding) throw new Error("receipt attempt binding not found");
    const expected: ReceiptIdentity = {
      schemaVersion: 1,
      jobId: binding.job_id,
      applicantId: binding.applicant_id,
      profileId: binding.profile_id,
      profileVersion: binding.profile_version,
      attemptId: input.attemptId,
      workflow: binding.workflow,
      company: binding.company,
      role: binding.title,
      requisition: binding.requisition ?? "",
      canonicalUrl: binding.canonical_url,
      jobContentHash: binding.job_content_hash,
      resumeHash: binding.resume_hash,
      auditHash: binding.audit_hash,
    };
    let receipt: ApplicationReceipt;
    try {
      receipt = validateReceipt(input.receipt, expected);
    } catch (error) {
      throw new Error("receipt validation failed", { cause: error });
    }
    const receiptHash = createHash("sha256")
      .update(JSON.stringify(receipt))
      .digest("hex");
    if (input.receiptHash !== receiptHash)
      throw new Error("receipt hash does not match validated receipt");
    return { receipt, receiptHash };
  }
  recordValidatedReceipt(input: {
    applicationId: number;
    attemptId: string;
    worker: string;
    receipt: unknown;
    receiptHash: string;
    now?: Date;
  }) {
    const now = input.now ?? new Date();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const validated = this.validateAttemptReceipt(input);
      const row = this.assertApplicationTransition(
        input.applicationId,
        "submitted",
        input.worker,
        input.attemptId,
        now,
      );
      this.receiptWriteAuthorized = true;
      try {
        this.db
          .prepare(
            "INSERT INTO application_receipts(attempt_id,application_id,receipt_hash,receipt_json,created_at) VALUES(?,?,?,?,?)",
          )
          .run(
            input.attemptId,
            input.applicationId,
            validated.receiptHash,
            JSON.stringify(validated.receipt),
            this.now(now),
          );
      } finally {
        this.receiptWriteAuthorized = false;
      }
      const updated = this.db
        .prepare(
          "UPDATE applications SET status='submitted',lease_until=NULL,worker=NULL,updated_at=?,submitted_at=? WHERE id=? AND status='applying' AND worker=? AND attempt_id=? AND lease_until>?",
        )
        .run(
          this.now(now),
          this.now(now),
          input.applicationId,
          input.worker,
          input.attemptId,
          this.now(now),
        );
      if (!updated.changes) throw new Error("active application lease changed");
      this.db
        .prepare(
          "UPDATE application_attempts SET status='submitted',finished_at=? WHERE attempt_id=? AND status='applying'",
        )
        .run(this.now(now), input.attemptId);
      this.event(row.job_id, "application.submitted", {
        applicationId: input.applicationId,
        attemptId: input.attemptId,
        receiptHash: validated.receiptHash,
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  recordReconciledReceipt(input: {
    applicationId: number;
    attemptId: string;
    receipt: unknown;
    receiptHash: string;
    now?: Date;
  }) {
    const now = input.now ?? new Date();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const validated = this.validateAttemptReceipt(input);
      const application = this.db
        .prepare("SELECT job_id,status FROM applications WHERE id=?")
        .get(input.applicationId) as
        { job_id: string; status: string } | undefined;
      const attempt = this.db
        .prepare(
          "SELECT status FROM application_attempts WHERE attempt_id=? AND application_id=?",
        )
        .get(input.attemptId, input.applicationId) as
        { status: string } | undefined;
      if (
        application?.status !== "submission_uncertain" ||
        attempt?.status !== "submission_uncertain"
      )
        throw new Error("receipt is not for an uncertain attempt");
      this.receiptWriteAuthorized = true;
      try {
        this.db
          .prepare(
            "INSERT INTO application_receipts(attempt_id,application_id,receipt_hash,receipt_json,created_at) VALUES(?,?,?,?,?)",
          )
          .run(
            input.attemptId,
            input.applicationId,
            validated.receiptHash,
            JSON.stringify(validated.receipt),
            this.now(now),
          );
      } finally {
        this.receiptWriteAuthorized = false;
      }
      this.db
        .prepare(
          "UPDATE applications SET status='submitted',reason=NULL,updated_at=?,submitted_at=? WHERE id=? AND status='submission_uncertain'",
        )
        .run(this.now(now), this.now(now), input.applicationId);
      this.db
        .prepare(
          "UPDATE application_attempts SET status='submitted',finished_at=?,reason=NULL WHERE attempt_id=? AND status='submission_uncertain'",
        )
        .run(this.now(now), input.attemptId);
      this.event(application.job_id, "application.reconciled_submitted", {
        applicationId: input.applicationId,
        attemptId: input.attemptId,
        receiptHash: validated.receiptHash,
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  recordUnresolvedReconciliation(applicationId: number, reason: string) {
    if (!reason.trim()) throw new Error("unresolved reconciliation needs a reason");
    const row = this.db
      .prepare("SELECT job_id,status FROM applications WHERE id=?")
      .get(applicationId) as { job_id: string; status: string } | undefined;
    if (!row || row.status !== "submission_uncertain")
      throw new Error("application is not awaiting reconciliation");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const updated = this.db
        .prepare(
          "UPDATE applications SET reason=?,updated_at=? WHERE id=? AND status='submission_uncertain'",
        )
        .run(reason, this.now(), applicationId);
      if (!updated.changes)
        throw new Error("application is not awaiting reconciliation");
      this.event(row.job_id, "application.reconciliation_unresolved", {
        applicationId,
        reason,
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  reconcileNotSubmitted(applicationId: number, attemptId: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT job_id,status,attempt_id FROM applications WHERE id=?")
        .get(applicationId) as
        | { job_id: string; status: string; attempt_id: string | null }
        | undefined;
      const attempt = this.db
        .prepare(
          "SELECT status FROM application_attempts WHERE application_id=? AND attempt_id=?",
        )
        .get(applicationId, attemptId) as { status: string } | undefined;
      if (
        !row ||
        row.status !== "submission_uncertain" ||
        row.attempt_id !== attemptId ||
        attempt?.status !== "submission_uncertain"
      )
        throw new Error("application is not awaiting reconciliation");
      const now = this.now();
      this.reconciliationWriteAuthorized = true;
      try {
        this.db
          .prepare(
            "UPDATE applications SET status='queued',attempt_id=NULL,reason=NULL,updated_at=? WHERE id=? AND status='submission_uncertain' AND attempt_id=?",
          )
          .run(now, applicationId, attemptId);
      } finally {
        this.reconciliationWriteAuthorized = false;
      }
      this.db
        .prepare(
          "UPDATE application_attempts SET status='failed_retryable',reason=?,finished_at=? WHERE application_id=? AND attempt_id=? AND status='submission_uncertain'",
        )
        .run(
          "reconciliation confirmed not submitted",
          now,
          applicationId,
          attemptId,
        );
      this.event(row.job_id, "application.reconciled_not_submitted", {
        applicationId,
        attemptId,
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  recoverExpired(now = new Date()) {
    const rows = this.db
      .prepare(
        "SELECT id,job_id,worker,attempt_id FROM applications WHERE status='applying' AND lease_until<=?",
      )
      .all(now.toISOString()) as any[];
    for (const row of rows) {
      const recoveryTime = new Date(now.getTime() - 1);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = this.db
          .prepare(
            "UPDATE applications SET status='submission_uncertain',reason=?,lease_until=NULL,worker=NULL,updated_at=? WHERE id=? AND status='applying' AND worker=? AND attempt_id=? AND lease_until<=?",
          )
          .run(
            "worker lease expired without terminal callback",
            this.now(recoveryTime),
            row.id,
            row.worker,
            row.attempt_id,
            now.toISOString(),
          );
        if (result.changes) {
          this.db
            .prepare(
              "UPDATE application_attempts SET status='submission_uncertain',finished_at=?,reason=? WHERE attempt_id=? AND status='applying'",
            )
            .run(
              this.now(recoveryTime),
              "worker lease expired without terminal callback",
              row.attempt_id,
            );
          this.event(
            row.job_id,
            "application.submission_uncertain",
            {
              applicationId: row.id,
              reason: "worker lease expired without terminal callback",
            },
            recoveryTime,
          );
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return rows.length;
  }
  retryAttempt(applicationId: number) {
    const current = this.db
      .prepare("SELECT status FROM applications WHERE id=?")
      .get(applicationId) as { status: ApplicationStatus } | undefined;
    if (current?.status === "submission_uncertain")
      throw new Error(
        "submission uncertain requires reconciliation before retry",
      );
    return this.retry(applicationId);
  }
  retry(applicationId: number) {
    const application = this.assertApplicationTransition(
      applicationId,
      "queued",
    );
    const result = this.db
      .prepare(
        "UPDATE applications SET status='queued',worker=NULL,lease_until=NULL,attempt_id=NULL,reason=NULL,updated_at=? WHERE id=? AND status IN ('blocked','needs_human','submission_uncertain','blocked_missing_fact','automation_blocked','failed_retryable')",
      )
      .run(this.now(), applicationId);
    if (!result.changes) throw new Error("application was not retryable");
    this.event(application.job_id, "application.retried", { applicationId });
  }
  listQueued(limit = 100) {
    return this.db
      .prepare(
        "SELECT a.job_id as jobId,j.title,j.company,j.canonical_url as canonicalUrl FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.status='queued' ORDER BY a.updated_at LIMIT ?",
      )
      .all(limit) as any[];
  }
  listApplications() {
    return this.db
      .prepare(
        "SELECT id,job_id as jobId,evaluation_id as evaluationId,profile_id as profileId,profile_version as profileVersion,status,worker,lease_until as leaseUntil,attempts,evidence_path as evidencePath,reason,override_reason as overrideReason,updated_at as updatedAt FROM applications ORDER BY id",
      )
      .all() as any[];
  }
  listAttempts() {
    return (
      this.db
        .prepare(
          "SELECT attempt_id,application_id,job_id,applicant_id,profile_id,profile_version,workflow,job_content_hash,evaluation_id,resume_hash,audit_hash,status,worker,lease_until,heartbeat_at,started_at,finished_at,reason FROM application_attempts ORDER BY started_at,attempt_id",
        )
        .all() as any[]
    ).map((row) => ({
      attemptId: row.attempt_id,
      applicationId: Number(row.application_id),
      jobId: row.job_id,
      applicantId: row.applicant_id,
      profileId: row.profile_id,
      profileVersion: Number(row.profile_version),
      workflow: row.workflow,
      jobContentHash: row.job_content_hash,
      evaluationId: Number(row.evaluation_id),
      resumeHash: row.resume_hash,
      auditHash: row.audit_hash,
      status: row.status,
      worker: row.worker,
      leaseUntil: row.lease_until,
      heartbeatAt: row.heartbeat_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      reason: row.reason,
    }));
  }
  listEvaluations() {
    return (
      this.db
        .prepare(
          "SELECT id,job_id,profile_id,profile_version,criteria_version,job_content_hash,decision,reasons_json,created_at FROM evaluations ORDER BY id",
        )
        .all() as any[]
    ).map((row) => ({
      id: Number(row.id),
      jobId: String(row.job_id),
      profileId: String(row.profile_id),
      profileVersion: Number(row.profile_version),
      criteriaVersion: String(row.criteria_version),
      jobContentHash: String(row.job_content_hash),
      decision: String(row.decision),
      reasons: JSON.parse(row.reasons_json),
      createdAt: String(row.created_at),
    }));
  }
  evaluationCohort(ids: number[]) {
    if (!ids.length) return [];
    const rows = this.db
      .prepare(
        `SELECT id,job_snapshot_json FROM evaluations WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id`,
      )
      .all(...ids) as Array<{ id: number; job_snapshot_json: string }>;
    if (rows.length !== new Set(ids).size)
      throw new Error("fixed cohort contains an unknown evaluation");
    return rows.map((row) => ({
      id: row.id,
      job: JSON.parse(row.job_snapshot_json) as NormalizedJob,
    }));
  }
  durableCounts() {
    const count = (table: string) =>
      Number(
        (this.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as any).n,
      );
    return {
      jobs: count("jobs"),
      evaluations: count("evaluations"),
      applications: count("applications"),
      events: count("events"),
    };
  }
  durableSnapshot() {
    const tables = [
      "jobs",
      "evaluations",
      "applications",
      "application_attempts",
      "application_receipts",
      "events",
      "source_health",
      "profiles",
      "profile_versions",
      "profile_events",
      "profile_imports",
    ].filter((table) =>
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(table),
    );
    return Object.fromEntries(
      tables.map((table) => [
        table,
        this.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ]),
    );
  }
  events(jobId: string) {
    return this.db
      .prepare("SELECT * FROM events WHERE job_id=? ORDER BY id")
      .all(jobId) as any[];
  }
  countSubmittedOn(day: string) {
    return Number(
      (
        this.db
          .prepare(
            "SELECT count(*) n FROM applications WHERE status='submitted' AND substr(submitted_at,1,10)=?",
          )
          .get(day) as any
      ).n,
    );
  }
  health(
    sourceKey: string,
    provider: string,
    status: "ok" | "failed" | "quarantined",
    rowCount: number,
    latencyMs: number,
    warning?: string,
  ) {
    const n = this.now();
    this.db
      .prepare(
        `INSERT INTO source_health VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source_key) DO UPDATE SET status=excluded.status,row_count=excluded.row_count,latency_ms=excluded.latency_ms,warning=excluded.warning,last_success=CASE WHEN excluded.status='ok' THEN excluded.updated_at ELSE source_health.last_success END,updated_at=excluded.updated_at`,
      )
      .run(
        sourceKey,
        provider,
        status,
        rowCount,
        latencyMs,
        warning ?? null,
        status === "ok" ? n : null,
        n,
      );
  }
  summary() {
    const jobs = (this.db.prepare("SELECT count(*) n FROM jobs").get() as any)
      .n;
    const decisions = this.db
      .prepare("SELECT decision,count(*) n FROM evaluations GROUP BY decision")
      .all();
    const applications = this.db
      .prepare("SELECT status,count(*) n FROM applications GROUP BY status")
      .all();
    const sources = this.db
      .prepare("SELECT * FROM source_health ORDER BY source_key")
      .all();
    return { jobs, decisions, applications, sources };
  }
}
