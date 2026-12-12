import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { NormalizedJob } from "./sources.js";
export type ApplicationStatus =
  | "queued"
  | "applying"
  | "submitted"
  | "needs_human"
  | "blocked"
  | "submission_uncertain";
export const ApplicationStatusSchema = z.enum([
  "queued",
  "applying",
  "submitted",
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
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,provider TEXT NOT NULL,source_key TEXT NOT NULL,title TEXT NOT NULL,company TEXT NOT NULL,canonical_url TEXT NOT NULL,requisition TEXT,description TEXT NOT NULL,locations_json TEXT NOT NULL,posted_at TEXT,compensation_json TEXT,active INTEGER NOT NULL DEFAULT 1,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evaluations(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,criteria_version TEXT NOT NULL,decision TEXT NOT NULL,reasons_json TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS applications(job_id TEXT PRIMARY KEY,status TEXT NOT NULL,worker TEXT,lease_until TEXT,attempt_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,evidence_path TEXT,reason TEXT,updated_at TEXT NOT NULL,submitted_at TEXT);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,job_id TEXT,type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS source_health(source_key TEXT PRIMARY KEY,provider TEXT NOT NULL,status TEXT NOT NULL,row_count INTEGER NOT NULL DEFAULT 0,latency_ms INTEGER NOT NULL DEFAULT 0,warning TEXT,last_success TEXT,updated_at TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are immutable'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events are immutable'); END;`);
    this.ensureSchema();
  }
  private ensureSchema() {
    const columns = this.db
      .prepare("PRAGMA table_info(applications)")
      .all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "attempt_id"))
      this.db.exec("ALTER TABLE applications ADD COLUMN attempt_id TEXT");
    this.db.exec(`
DELETE FROM evaluations
WHERE id NOT IN (
  SELECT MIN(id) FROM evaluations GROUP BY job_id, criteria_version
);
CREATE UNIQUE INDEX IF NOT EXISTS evaluations_job_criteria_unique
ON evaluations(job_id, criteria_version);
`);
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
    jobId: string,
    status: ApplicationStatus,
    worker?: string,
    attemptId?: string,
    now = new Date(),
  ) {
    const row = this.db
      .prepare(
        "SELECT status,worker,lease_until,attempt_id FROM applications WHERE job_id=?",
      )
      .get(jobId) as
      | {
          status: ApplicationStatus;
          worker: string | null;
          lease_until: string | null;
          attempt_id: string | null;
        }
      | undefined;
    if (!row) throw new Error("application not found");
    const allowed: Record<ApplicationStatus, ApplicationStatus[]> = {
      queued: ["applying"],
      applying: ["submitted", "needs_human", "blocked", "submission_uncertain"],
      submitted: [],
      needs_human: ["queued"],
      blocked: ["queued"],
      submission_uncertain: ["queued"],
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
  }
  upsertJob(j: NormalizedJob) {
    const n = this.now();
    this.db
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
  }
  getJob(id: string) {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as any;
    return r
      ? {
          ...r,
          canonicalUrl: r.canonical_url,
          sourceKey: r.source_key,
          description: r.description,
          locations: JSON.parse(r.locations_json),
          compensation: r.compensation_json
            ? JSON.parse(r.compensation_json)
            : undefined,
        }
      : undefined;
  }
  recordEvaluation(
    jobId: string,
    version: string,
    decision: string,
    reasons: unknown[],
  ) {
    const result = this.db
      .prepare(
        "INSERT INTO evaluations(job_id,criteria_version,decision,reasons_json,created_at) VALUES(?,?,?,?,?) ON CONFLICT(job_id,criteria_version) DO NOTHING",
      )
      .run(jobId, version, decision, JSON.stringify(reasons), this.now());
    if (result.changes)
      this.event(jobId, "job.evaluated", { decision, version, reasons });
    return result.changes === 1;
  }
  queue(jobId: string) {
    const n = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare(
          `INSERT INTO applications(job_id,status,updated_at) VALUES(?,'queued',?) ON CONFLICT(job_id) DO NOTHING`,
        )
        .run(jobId, n);
      if (result.changes) this.event(jobId, "application.queued");
      this.db.exec("COMMIT");
      return result.changes === 1;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  claim(worker: string, leaseSeconds: number, now = new Date()) {
    const until = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    const attemptId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT job_id FROM applications WHERE status='queued' ORDER BY updated_at LIMIT 1",
        )
        .get() as any;
      if (!row) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const x = this.db
        .prepare(
          "UPDATE applications SET status='applying',worker=?,lease_until=?,attempt_id=?,attempts=attempts+1,updated_at=? WHERE job_id=? AND status='queued'",
        )
        .run(worker, until, attemptId, this.now(now), row.job_id);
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
  heartbeat(
    jobId: string,
    worker: string,
    attemptId: string,
    leaseSeconds = 300,
  ) {
    const now = new Date();
    const until = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    const x = this.db
      .prepare(
        "UPDATE applications SET lease_until=?,updated_at=? WHERE job_id=? AND worker=? AND attempt_id=? AND status='applying' AND lease_until>?",
      )
      .run(until, this.now(now), jobId, worker, attemptId, this.now(now));
    if (!x.changes) throw new Error("active lease not found");
    this.event(jobId, "application.heartbeat", { worker, attemptId });
  }
  finish(
    jobId: string,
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
    this.assertApplicationTransition(jobId, status, o.worker, o.attemptId, now);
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
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const x = this.db
        .prepare(
          "UPDATE applications SET status=?,evidence_path=?,reason=?,lease_until=NULL,worker=NULL,attempt_id=NULL,updated_at=?,submitted_at=? WHERE job_id=? AND status='applying' AND worker=? AND attempt_id=? AND lease_until>?",
        )
        .run(
          status,
          o.evidencePath ?? null,
          o.reason ?? null,
          n,
          status === "submitted" ? n : null,
          jobId,
          o.worker!,
          o.attemptId!,
          n,
        );
      if (!x.changes) throw new Error("active application lease changed");
      this.event(jobId, `application.${status}`, {
        evidencePath: o.evidencePath,
        reason: o.reason,
        worker: o.worker,
        attemptId: o.attemptId,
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
        "SELECT job_id,worker,attempt_id FROM applications WHERE status='applying' AND lease_until<?",
      )
      .all(now.toISOString()) as any[];
    for (const row of rows) {
      const recoveryTime = new Date(now.getTime() - 1);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = this.db
          .prepare(
            "UPDATE applications SET status='submission_uncertain',reason=?,lease_until=NULL,worker=NULL,attempt_id=NULL,updated_at=? WHERE job_id=? AND status='applying' AND worker=? AND attempt_id=? AND lease_until<?",
          )
          .run(
            "worker lease expired without terminal callback",
            this.now(recoveryTime),
            row.job_id,
            row.worker,
            row.attempt_id,
            now.toISOString(),
          );
        if (result.changes)
          this.event(
            row.job_id,
            "application.submission_uncertain",
            {
              reason: "worker lease expired without terminal callback",
            },
            recoveryTime,
          );
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return rows.length;
  }
  retry(jobId: string) {
    this.assertApplicationTransition(jobId, "queued");
    const result = this.db
      .prepare(
        "UPDATE applications SET status='queued',worker=NULL,lease_until=NULL,reason=NULL,updated_at=? WHERE job_id=? AND status IN ('blocked','needs_human','submission_uncertain')",
      )
      .run(this.now(), jobId);
    if (!result.changes) throw new Error("application was not retryable");
    this.event(jobId, "application.retried");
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
        "SELECT job_id as jobId,status,worker,lease_until as leaseUntil,attempts,evidence_path as evidencePath,reason,updated_at as updatedAt FROM applications ORDER BY updated_at",
      )
      .all() as any[];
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
