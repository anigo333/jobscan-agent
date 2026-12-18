import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as YAML from "yaml";
import { z } from "zod";
import { candidateSchema } from "../config.js";
import type { AuthoritativeFact } from "../application/answers.js";

const slugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "invalid profile slug");
const factSchema = z.object({
  id: z.string().min(1),
  field: z.string().min(1),
  value: z.union([z.string(), z.boolean(), z.number(), z.array(z.string())]),
  authority: z.enum(["verified", "staged"]),
  provenance: z.string().min(1),
  ownership: z.object({ profile: slugSchema }).optional(),
  allowedVariants: z.array(z.string().min(1)).optional(),
  prohibitedInferences: z.array(z.string().min(1)).optional(),
});
const importSchema = z.object({
  synthetic: z.literal(true),
  facts: z.array(
    z.object({
      id: z.string().min(1),
      field: z.string().min(1),
      value: z.union([
        z.string(),
        z.boolean(),
        z.number(),
        z.array(z.string()),
      ]),
    }),
  ),
});
const answerKeySchema = z
  .string()
  .regex(
    /^(identity|contact|legal|eeo|application)\.[a-z0-9][a-z0-9_.-]*$/,
    "invalid semantic answer key",
  );
const answerSchema = z.union([
  z.object({ value: z.unknown(), provenance: z.string() }),
  z.object({ policy: z.enum(["ask_each_time", "block_if_unknown"]) }),
]);
const answersSchema = z.object({
  schemaVersion: z.literal(1),
  answers: z.record(answerKeySchema, answerSchema),
});
export type ProfileAnswers = Record<string, AuthoritativeFact>;
export type ProfileFact = z.infer<typeof factSchema>;
export type Readiness = "resume" | "scan" | "apply";
const readinessPurposes: Readiness[] = ["resume", "scan", "apply"];

type ProfileRow = {
  id: string;
  slug: string;
  target_role: string;
  status: string;
  current_version: number;
  created_at: string;
};
type FactRow = {
  id: string;
  field: string;
  value_json: string;
  authority: "verified" | "staged";
  provenance: string;
  evidence_json: string;
};
type VersionRow = { manifest_hash: string; manifest_json: string };

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
function hash(value: unknown) {
  return createHash("sha256").update(stable(value)).digest("hex");
}
function privateDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(directory, 0o700);
}
function privateFile(file: string, value: string) {
  privateDirectory(path.dirname(file));
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, value, { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
  if (process.platform !== "win32") chmodSync(file, 0o600);
}

export class ProfileStore {
  private db: DatabaseSync;
  private profilesRoot: string;

  constructor(private root: string) {
    privateDirectory(root);
    this.profilesRoot = path.join(root, "profiles");
    privateDirectory(this.profilesRoot);
    const databaseFile = path.join(root, "jobscan.db");
    this.db = new DatabaseSync(databaseFile);
    if (process.platform !== "win32") chmodSync(databaseFile, 0o600);
    this.db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS profiles(id TEXT PRIMARY KEY,slug TEXT NOT NULL UNIQUE,target_role TEXT NOT NULL,status TEXT NOT NULL,current_version INTEGER NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS profile_facts(profile_id TEXT NOT NULL,id TEXT NOT NULL,field TEXT NOT NULL,value_json TEXT NOT NULL,authority TEXT NOT NULL,provenance TEXT NOT NULL,PRIMARY KEY(profile_id,id),FOREIGN KEY(profile_id) REFERENCES profiles(id));
CREATE TABLE IF NOT EXISTS profile_fact_revisions(id INTEGER PRIMARY KEY,profile_id TEXT NOT NULL,fact_id TEXT NOT NULL,revision INTEGER NOT NULL,field TEXT NOT NULL,value_json TEXT NOT NULL,authority TEXT NOT NULL,provenance TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(profile_id,fact_id,revision),FOREIGN KEY(profile_id) REFERENCES profiles(id));
CREATE TABLE IF NOT EXISTS profile_versions(profile_id TEXT NOT NULL,version INTEGER NOT NULL,manifest_hash TEXT NOT NULL,manifest_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(profile_id,version),FOREIGN KEY(profile_id) REFERENCES profiles(id));
CREATE TABLE IF NOT EXISTS profile_employer_answers(profile_id TEXT NOT NULL,employer TEXT NOT NULL,version INTEGER NOT NULL,answers_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(profile_id,employer,version),FOREIGN KEY(profile_id,version) REFERENCES profile_versions(profile_id,version));
CREATE TABLE IF NOT EXISTS profile_events(id INTEGER PRIMARY KEY,profile_id TEXT NOT NULL,type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(profile_id) REFERENCES profiles(id));
CREATE TABLE IF NOT EXISTS profile_imports(id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,source_path TEXT NOT NULL,source_hash TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(profile_id) REFERENCES profiles(id));
CREATE TABLE IF NOT EXISTS profile_import_items(import_id TEXT NOT NULL,fact_id TEXT NOT NULL,field TEXT NOT NULL,value_json TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(import_id,fact_id),FOREIGN KEY(import_id) REFERENCES profile_imports(id));
CREATE TRIGGER IF NOT EXISTS profile_versions_no_update BEFORE UPDATE ON profile_versions BEGIN SELECT RAISE(ABORT,'profile versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_versions_no_delete BEFORE DELETE ON profile_versions BEGIN SELECT RAISE(ABORT,'profile versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_employer_answers_no_update BEFORE UPDATE ON profile_employer_answers BEGIN SELECT RAISE(ABORT,'profile employer answers are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_employer_answers_no_delete BEFORE DELETE ON profile_employer_answers BEGIN SELECT RAISE(ABORT,'profile employer answers are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_fact_revisions_no_update BEFORE UPDATE ON profile_fact_revisions BEGIN SELECT RAISE(ABORT,'fact revisions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_fact_revisions_no_delete BEFORE DELETE ON profile_fact_revisions BEGIN SELECT RAISE(ABORT,'fact revisions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_events_no_update BEFORE UPDATE ON profile_events BEGIN SELECT RAISE(ABORT,'profile events are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_events_no_delete BEFORE DELETE ON profile_events BEGIN SELECT RAISE(ABORT,'profile events are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_imports_no_delete BEFORE DELETE ON profile_imports BEGIN SELECT RAISE(ABORT,'profile imports are immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_import_items_no_delete BEFORE DELETE ON profile_import_items BEGIN SELECT RAISE(ABORT,'profile import items are immutable'); END;`);
    const factColumns = this.db
      .prepare("PRAGMA table_info(profile_facts)")
      .all() as Array<{ name: string }>;
    if (!factColumns.some((column) => column.name === "evidence_json"))
      this.db.exec(
        "ALTER TABLE profile_facts ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '{}'",
      );
    this.migrateCurrentAnswerFiles();
    this.migrateVersionedEmployerAnswerFiles();
  }

  raw() {
    return this.db;
  }
  close() {
    this.db.close();
  }
  private now() {
    return new Date().toISOString();
  }
  private row(slug: string): ProfileRow {
    const row = this.db
      .prepare("SELECT * FROM profiles WHERE slug=?")
      .get(slug) as ProfileRow | undefined;
    if (!row) throw new Error(`profile not found: ${slug}`);
    return row;
  }
  private facts(profileId: string): ProfileFact[] {
    const rows = this.db
      .prepare(
        "SELECT id,field,value_json,authority,provenance,evidence_json FROM profile_facts WHERE profile_id=? ORDER BY id",
      )
      .all(profileId) as FactRow[];
    return rows.map((row) =>
      factSchema.parse({
        id: row.id,
        field: row.field,
        value: JSON.parse(row.value_json),
        authority: row.authority,
        provenance: row.provenance,
        ...JSON.parse(row.evidence_json),
      }),
    );
  }
  private answerFile(profileId: string) {
    return path.join(this.profilesRoot, profileId, "answers.yaml");
  }
  private answers(profileId: string): ProfileAnswers {
    try {
      return answersSchema.parse(
        YAML.parse(readFileSync(this.answerFile(profileId), "utf8")),
      ).answers;
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return {};
      throw error;
    }
  }
  private writeAnswers(profileId: string, answers: ProfileAnswers) {
    const parsed = answersSchema.parse({ schemaVersion: 1, answers });
    privateFile(this.answerFile(profileId), YAML.stringify(parsed));
    return parsed.answers;
  }
  private employerAnswerFile(profileId: string, employer: string) {
    return path.join(
      this.profilesRoot,
      profileId,
      "employers",
      employer,
      "answers.yaml",
    );
  }
  private employerVersionAnswerFile(
    profileId: string,
    employer: string,
    version: number,
  ) {
    return path.join(
      this.profilesRoot,
      profileId,
      "employers",
      employer,
      "versions",
      String(version),
      "answers.yaml",
    );
  }
  private readAnswerFile(file: string): ProfileAnswers {
    return answersSchema.parse(YAML.parse(readFileSync(file, "utf8"))).answers;
  }
  private writeEmployerAnswers(
    profileId: string,
    employer: string,
    answers: ProfileAnswers,
    version?: number,
  ) {
    const parsed = answersSchema.parse({ schemaVersion: 1, answers });
    privateFile(
      version === undefined
        ? this.employerAnswerFile(profileId, employer)
        : this.employerVersionAnswerFile(profileId, employer, version),
      YAML.stringify(parsed),
    );
  }
  private migrateCurrentAnswerFiles() {
    const rows = this.db.prepare("SELECT id FROM profiles").all() as Array<{
      id: string;
    }>;
    for (const { id } of rows) {
      const file = this.answerFile(id);
      try {
        const source = YAML.parse(readFileSync(file, "utf8"));
        if (
          source &&
          typeof source === "object" &&
          Object.keys(source as Record<string, unknown>).length === 1 &&
          Array.isArray((source as { items?: unknown }).items) &&
          (source as { items: unknown[] }).items.length === 0
        ) {
          this.writeAnswers(id, {});
          continue;
        }
        answersSchema.parse(source);
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          (error as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          this.writeAnswers(id, {});
          continue;
        }
        throw error;
      }
    }
  }
  private migrateVersionedEmployerAnswerFiles() {
    const rows = this.db
      .prepare("SELECT id FROM profiles")
      .all() as Array<{ id: string }>;
    for (const row of rows) {
      const employersRoot = path.join(this.profilesRoot, row.id, "employers");
      let employers: string[];
      try {
        employers = readdirSync(employersRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          (error as NodeJS.ErrnoException).code === "ENOENT"
        )
          continue;
        throw error;
      }
      for (const employer of employers) {
        const versionsRoot = path.join(
          this.profilesRoot,
          row.id,
          "employers",
          employer,
          "versions",
        );
        let versions: number[];
        try {
          versions = readdirSync(versionsRoot, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
            .map((entry) => Number(entry.name));
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            (error as NodeJS.ErrnoException).code === "ENOENT"
          )
            continue;
          throw error;
        }
        for (const version of versions) {
          const answers = this.readAnswerFile(
            this.employerVersionAnswerFile(row.id, employer, version),
          );
          this.db
            .prepare(
              "INSERT OR IGNORE INTO profile_employer_answers(profile_id,employer,version,answers_json,created_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM profile_versions WHERE profile_id=? AND version=?)",
            )
            .run(
              row.id,
              employer,
              version,
              JSON.stringify(answers),
              this.now(),
              row.id,
              version,
            );
        }
      }
    }
  }
  private event(profileId: string, type: string, payload: unknown = {}) {
    this.db
      .prepare(
        "INSERT INTO profile_events(profile_id,type,payload_json,created_at) VALUES(?,?,?,?)",
      )
      .run(profileId, type, JSON.stringify(payload), this.now());
  }
  private mutable(row: ProfileRow) {
    if (row.status === "archived")
      throw new Error("cannot mutate an archived profile");
  }
  private appendFactRevision(
    profileId: string,
    fact: ProfileFact,
    state: "active" | "superseded",
  ) {
    const revision = (
      this.db
        .prepare(
          "SELECT COALESCE(MAX(revision),0)+1 AS revision FROM profile_fact_revisions WHERE profile_id=? AND fact_id=?",
        )
        .get(profileId, fact.id) as { revision: number }
    ).revision;
    this.db
      .prepare(
        "INSERT INTO profile_fact_revisions(profile_id,fact_id,revision,field,value_json,authority,provenance,state,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        profileId,
        fact.id,
        revision,
        fact.field,
        JSON.stringify(fact.value),
        fact.authority,
        fact.provenance,
        state,
        this.now(),
      );
    return revision;
  }
  private snapshot(
    row: ProfileRow,
    version: number,
    employerOverrides: Record<string, ProfileAnswers> = {},
  ) {
    const facts = this.facts(row.id);
    const answers = this.answers(row.id);
    const manifest = {
      schemaVersion: 2,
      profileId: row.id,
      slug: row.slug,
      targetRole: row.target_role,
      status: row.status,
      version,
      facts,
      answers,
    };
    const manifestHash = hash(manifest);
    const manifestJson =
      JSON.stringify({ ...manifest, manifestHash }, null, 2) + "\n";
    this.db
      .prepare(
        "INSERT INTO profile_versions(profile_id,version,manifest_hash,manifest_json,created_at) VALUES(?,?,?,?,?)",
      )
      .run(row.id, version, manifestHash, manifestJson, this.now());
    const employerAnswers = new Map<string, ProfileAnswers>();
    if (row.current_version > 0) {
      const previous = this.db
        .prepare(
          "SELECT employer,answers_json FROM profile_employer_answers WHERE profile_id=? AND version=? ORDER BY employer",
        )
        .all(row.id, row.current_version) as Array<{
        employer: string;
        answers_json: string;
      }>;
      for (const item of previous)
        employerAnswers.set(
          item.employer,
          answersSchema.parse({
            schemaVersion: 1,
            answers: JSON.parse(item.answers_json),
          }).answers,
        );
    }
    for (const [employer, overlay] of Object.entries(employerOverrides))
      employerAnswers.set(employer, overlay);
    for (const [employer, overlay] of employerAnswers) {
      this.db
        .prepare(
          "INSERT INTO profile_employer_answers(profile_id,employer,version,answers_json,created_at) VALUES(?,?,?,?,?)",
        )
        .run(row.id, employer, version, JSON.stringify(overlay), this.now());
      this.writeEmployerAnswers(row.id, employer, overlay, version);
    }
    this.db
      .prepare("UPDATE profiles SET current_version=? WHERE id=?")
      .run(version, row.id);
    const directory = path.join(this.profilesRoot, row.id);
    privateFile(
      path.join(directory, "profile.yaml"),
      YAML.stringify({
        schemaVersion: 1,
        id: row.id,
        slug: row.slug,
        targetRole: row.target_role,
        status: row.status,
        currentVersion: version,
      }),
    );
    privateFile(path.join(directory, "facts.yaml"), YAML.stringify({ facts }));
    for (const name of [
      "accomplishments.yaml",
      "projects.yaml",
      "claim-boundaries.yaml",
    ])
      privateFile(path.join(directory, name), YAML.stringify({ items: [] }));
    this.writeAnswers(row.id, answers);
    privateDirectory(path.join(directory, "source-documents"));
    privateFile(
      path.join(directory, "versions", String(version), "manifest.json"),
      manifestJson,
    );
    return { version, manifestHash };
  }

  create(slug: string, targetRole: string) {
    slugSchema.parse(slug);
    if (!targetRole.trim()) throw new Error("target role is required");
    const id = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const createdAt = this.now();
      this.db
        .prepare("INSERT INTO profiles VALUES(?,?,?,?,?,?)")
        .run(id, slug, targetRole.trim(), "draft", 0, createdAt);
      this.event(id, "profile.created", {
        slug,
        targetRole: targetRole.trim(),
      });
      const version = this.snapshot(this.row(slug), 1);
      this.db.exec("COMMIT");
      return {
        id,
        slug,
        targetRole: targetRole.trim(),
        status: "draft",
        ...version,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  list() {
    return this.db
      .prepare(
        "SELECT id,slug,target_role AS targetRole,status,current_version AS version FROM profiles ORDER BY slug",
      )
      .all();
  }
  show(slug: string) {
    const row = this.row(slug);
    const version = this.db
      .prepare(
        "SELECT manifest_hash FROM profile_versions WHERE profile_id=? AND version=?",
      )
      .get(row.id, row.current_version) as { manifest_hash: string };
    return {
      id: row.id,
      slug: row.slug,
      targetRole: row.target_role,
      status: row.status,
      version: row.current_version,
      manifestHash: version.manifest_hash,
      facts: this.facts(row.id),
    };
  }
  showVersion(slug: string, version: number) {
    const row = this.row(slug);
    const stored = this.db
      .prepare(
        "SELECT manifest_hash,manifest_json FROM profile_versions WHERE profile_id=? AND version=?",
      )
      .get(row.id, version) as VersionRow | undefined;
    if (!stored) throw new Error(`profile version not found: ${version}`);
    const manifest = JSON.parse(stored.manifest_json) as Record<
      string,
      unknown
    >;
    if (manifest.profileId !== row.id || manifest.version !== version)
      throw new Error("profile version identity binding is invalid");
    return { ...manifest, answers: manifest.answers ?? {} } as {
      schemaVersion: number;
      profileId: string;
      slug: string;
      targetRole: string;
      status: string;
      version: number;
      facts: ProfileFact[];
      answers: ProfileAnswers;
      manifestHash: string;
    };
  }
  setAnswers(slug: string, answers: ProfileAnswers) {
    const row = this.row(slug);
    this.mutable(row);
    const parsed = answersSchema.parse({ schemaVersion: 1, answers }).answers;
    const previous = readFileSync(this.answerFile(row.id), "utf8");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.writeAnswers(row.id, parsed);
      this.event(row.id, "answers.replaced", {
        keys: Object.keys(parsed).sort(),
      });
      const result = this.snapshot(row, row.current_version + 1);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      privateFile(this.answerFile(row.id), previous);
      throw error;
    }
  }
  setEmployerAnswers(slug: string, employer: string, answers: ProfileAnswers) {
    const row = this.row(slug);
    this.mutable(row);
    slugSchema.parse(employer);
    const parsed = answersSchema.parse({ schemaVersion: 1, answers }).answers;
    const frozen = this.showVersion(slug, row.current_version).answers;
    const conflicts = Object.keys(parsed).filter((key) =>
      Object.hasOwn(frozen, key),
    );
    if (conflicts.length)
      throw new Error(
        `employer answers cannot override frozen generic authority: ${conflicts.join(", ")}`,
      );
    const mutableFile = this.employerAnswerFile(row.id, employer);
    let previous: string | undefined;
    try {
      previous = readFileSync(mutableFile, "utf8");
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      ))
        throw error;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.snapshot(row, row.current_version + 1, {
        [employer]: parsed,
      });
      this.writeEmployerAnswers(row.id, employer, parsed);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (previous === undefined) rmSync(mutableFile, { force: true });
      else privateFile(mutableFile, previous);
      throw error;
    }
  }
  answersForVersion(slug: string, version: number, employer?: string) {
    const generic = this.showVersion(slug, version).answers;
    if (!employer) return generic;
    slugSchema.parse(employer);
    const row = this.row(slug);
    const stored = this.db
      .prepare(
        "SELECT answers_json FROM profile_employer_answers WHERE profile_id=? AND employer=? AND version=?",
      )
      .get(row.id, employer, version) as { answers_json: string } | undefined;
    if (!stored) return generic;
    const overlay = answersSchema.parse({
      schemaVersion: 1,
      answers: JSON.parse(stored.answers_json),
    }).answers;
    const conflicts = Object.keys(overlay).filter((key) =>
      Object.hasOwn(generic, key),
    );
    if (conflicts.length)
      throw new Error(
        `employer answers cannot override frozen generic authority: ${conflicts.join(", ")}`,
      );
    return { ...generic, ...overlay };
  }
  verifyVersion(slug: string, version: number) {
    const row = this.row(slug);
    const stored = this.db
      .prepare(
        "SELECT manifest_hash,manifest_json FROM profile_versions WHERE profile_id=? AND version=?",
      )
      .get(row.id, version) as VersionRow | undefined;
    if (!stored) throw new Error(`profile version not found: ${version}`);
    let databaseValid = false;
    try {
      const { manifestHash, ...manifest } = JSON.parse(
        stored.manifest_json,
      ) as {
        manifestHash?: string;
        profileId?: string;
        version?: number;
      } & Record<string, unknown>;
      databaseValid =
        manifest.profileId === row.id &&
        manifest.version === version &&
        manifestHash === stored.manifest_hash &&
        hash(manifest) === stored.manifest_hash;
    } catch {
      databaseValid = false;
    }
    let artifactValid = false;
    try {
      artifactValid =
        readFileSync(
          path.join(
            this.profilesRoot,
            row.id,
            "versions",
            String(version),
            "manifest.json",
          ),
          "utf8",
        ) === stored.manifest_json;
    } catch {
      artifactValid = false;
    }
    return {
      valid: databaseValid && artifactValid,
      databaseValid,
      artifactValid,
    };
  }
  private setStatus(slug: string, status: "active" | "archived") {
    const row = this.row(slug);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (status === "active") {
        const previouslyActive = this.db
          .prepare("SELECT * FROM profiles WHERE status='active' AND id<>?")
          .all(row.id) as ProfileRow[];
        this.db
          .prepare(
            "UPDATE profiles SET status='draft' WHERE status='active' AND id<>?",
          )
          .run(row.id);
        for (const active of previouslyActive) {
          this.event(active.id, "profile.deactivated", {
            activatedProfileId: row.id,
          });
          this.snapshot(
            { ...active, status: "draft" },
            active.current_version + 1,
          );
        }
      }
      this.db
        .prepare("UPDATE profiles SET status=? WHERE id=?")
        .run(status, row.id);
      this.event(row.id, `profile.${status}`);
      const result = this.snapshot({ ...row, status }, row.current_version + 1);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  activate(slug: string) {
    return this.setStatus(slug, "active");
  }
  archive(slug: string) {
    return this.setStatus(slug, "archived");
  }

  addFact(slug: string, fact: ProfileFact) {
    const parsed = factSchema.parse(fact);
    if (parsed.authority !== "verified")
      throw new Error("direct facts must be verified explicitly");
    const row = this.row(slug);
    this.mutable(row);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO profile_facts(profile_id,id,field,value_json,authority,provenance,evidence_json) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          row.id,
          parsed.id,
          parsed.field,
          JSON.stringify(parsed.value),
          parsed.authority,
          parsed.provenance,
          JSON.stringify({
            ownership: parsed.ownership,
            allowedVariants: parsed.allowedVariants ?? [],
            prohibitedInferences: parsed.prohibitedInferences ?? [],
          }),
        );
      const revision = this.appendFactRevision(row.id, parsed, "active");
      this.event(row.id, "fact.added", {
        factId: parsed.id,
        revision,
        provenance: parsed.provenance,
      });
      const result = this.snapshot(row, row.current_version + 1);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  amendFact(
    slug: string,
    factId: string,
    value: ProfileFact["value"],
    provenance?: string,
  ) {
    const row = this.row(slug);
    this.mutable(row);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db
        .prepare(
          "SELECT id,field,value_json,authority,provenance,evidence_json FROM profile_facts WHERE profile_id=? AND id=?",
        )
        .get(row.id, factId) as FactRow | undefined;
      if (!current) throw new Error(`fact not found: ${factId}`);
      const amended = factSchema.parse({
        id: current.id,
        field: current.field,
        value,
        authority: current.authority,
        provenance: provenance?.trim() || current.provenance,
        ...JSON.parse(current.evidence_json),
      });
      this.db
        .prepare(
          "UPDATE profile_facts SET value_json=?,provenance=? WHERE profile_id=? AND id=?",
        )
        .run(JSON.stringify(amended.value), amended.provenance, row.id, factId);
      const revision = this.appendFactRevision(row.id, amended, "active");
      this.event(row.id, "fact.amended", {
        factId,
        revision,
        provenance: amended.provenance,
      });
      const version = this.snapshot(row, row.current_version + 1);
      this.db.exec("COMMIT");
      return version;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  supersedeFact(slug: string, factId: string, replacement: ProfileFact) {
    const parsed = factSchema.parse(replacement);
    if (parsed.authority !== "verified")
      throw new Error("replacement facts must be verified explicitly");
    if (parsed.id === factId)
      throw new Error(
        "replacement fact id must differ from superseded fact id",
      );
    const row = this.row(slug);
    this.mutable(row);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db
        .prepare(
          "SELECT id,field,value_json,authority,provenance,evidence_json FROM profile_facts WHERE profile_id=? AND id=?",
        )
        .get(row.id, factId) as FactRow | undefined;
      if (!current) throw new Error(`fact not found: ${factId}`);
      const prior = factSchema.parse({
        id: current.id,
        field: current.field,
        value: JSON.parse(current.value_json),
        authority: current.authority,
        provenance: current.provenance,
        ...JSON.parse(current.evidence_json),
      });
      this.db
        .prepare("DELETE FROM profile_facts WHERE profile_id=? AND id=?")
        .run(row.id, factId);
      this.db
        .prepare(
          "INSERT INTO profile_facts(profile_id,id,field,value_json,authority,provenance,evidence_json) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          row.id,
          parsed.id,
          parsed.field,
          JSON.stringify(parsed.value),
          parsed.authority,
          parsed.provenance,
          JSON.stringify({
            ownership: parsed.ownership,
            allowedVariants: parsed.allowedVariants ?? [],
            prohibitedInferences: parsed.prohibitedInferences ?? [],
          }),
        );
      const supersededRevision = this.appendFactRevision(
        row.id,
        prior,
        "superseded",
      );
      const replacementRevision = this.appendFactRevision(
        row.id,
        parsed,
        "active",
      );
      this.event(row.id, "fact.superseded", {
        factId,
        replacementId: parsed.id,
        supersededRevision,
        replacementRevision,
        provenance: parsed.provenance,
      });
      const version = this.snapshot(row, row.current_version + 1);
      this.db.exec("COMMIT");
      return version;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async stageImport(slug: string, sourcePath: string) {
    const row = this.row(slug);
    const source = await readFile(sourcePath, "utf8");
    const parsed = importSchema.parse(YAML.parse(source));
    const sourceHash = createHash("sha256").update(source).digest("hex");
    const id = hash({ profileId: row.id, sourceHash });
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.mutable(this.row(slug));
      const existing = this.db
        .prepare(
          "SELECT id,status FROM profile_imports WHERE id=? AND profile_id=?",
        )
        .get(id, row.id) as { id: string; status: string } | undefined;
      if (existing) {
        this.db.exec("COMMIT");
        return {
          id: existing.id,
          sourceHash,
          status: existing.status,
          count: parsed.facts.length,
        };
      }
      this.db
        .prepare("INSERT INTO profile_imports VALUES(?,?,?,?,?,?)")
        .run(
          id,
          row.id,
          path.resolve(sourcePath),
          sourceHash,
          "staged",
          this.now(),
        );
      const insert = this.db.prepare(
        "INSERT INTO profile_import_items VALUES(?,?,?,?,?)",
      );
      for (const fact of parsed.facts)
        insert.run(
          id,
          fact.id,
          fact.field,
          JSON.stringify(fact.value),
          "staged",
        );
      this.event(row.id, "import.staged", {
        importId: id,
        sourceHash,
        count: parsed.facts.length,
      });
      privateFile(
        path.join(this.profilesRoot, row.id, "source-documents", `${id}.yaml`),
        source,
      );
      this.db.exec("COMMIT");
      return {
        id,
        sourceHash,
        status: "staged",
        count: parsed.facts.length,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  listImports(slug: string) {
    const row = this.row(slug);
    return this.db
      .prepare(
        "SELECT id,source_path AS sourcePath,source_hash AS sourceHash,status,created_at AS createdAt FROM profile_imports WHERE profile_id=? ORDER BY created_at",
      )
      .all(row.id) as Array<{
      id: string;
      sourcePath: string;
      sourceHash: string;
      status: string;
      createdAt: string;
    }>;
  }
  showImport(slug: string, importId: string) {
    const row = this.row(slug);
    const imported = this.db
      .prepare(
        "SELECT id,profile_id,source_hash,status FROM profile_imports WHERE id=? AND profile_id=?",
      )
      .get(importId, row.id) as
      | { id: string; profile_id: string; source_hash: string; status: string }
      | undefined;
    if (!imported) throw new Error("import not found for profile");
    const items = this.db
      .prepare(
        "SELECT fact_id,field,value_json,status FROM profile_import_items WHERE import_id=? ORDER BY fact_id",
      )
      .all(importId) as Array<{
      fact_id: string;
      field: string;
      value_json: string;
      status: string;
    }>;
    return {
      id: imported.id,
      profileId: imported.profile_id,
      sourceHash: imported.source_hash,
      status: imported.status,
      items: items.map((item) => ({
        factId: item.fact_id,
        field: item.field,
        value: JSON.parse(item.value_json) as ProfileFact["value"],
        status: item.status,
      })),
    };
  }
  private resolveImport(
    slug: string,
    importId: string,
    factIds: string[],
    decision: "accepted" | "rejected",
    actor?: string,
  ) {
    if (!factIds.length)
      throw new Error("at least one staged fact id is required");
    const actorIdentity = actor?.trim();
    if (!actorIdentity) throw new Error("actor identity is required");
    const row = this.row(slug);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.mutable(this.row(slug));
      const imported = this.db
        .prepare("SELECT profile_id FROM profile_imports WHERE id=?")
        .get(importId) as { profile_id: string } | undefined;
      if (!imported || imported.profile_id !== row.id)
        throw new Error("import not found for profile");
      for (const factId of factIds) {
        const item = this.db
          .prepare(
            "SELECT field,value_json,status FROM profile_import_items WHERE import_id=? AND fact_id=?",
          )
          .get(importId, factId) as
          { field: string; value_json: string; status: string } | undefined;
        if (!item) throw new Error(`import fact not found: ${factId}`);
        if (item.status !== "staged")
          throw new Error(`import fact already resolved: ${factId}`);
        if (decision === "accepted")
          this.db
            .prepare(
              "INSERT INTO profile_facts(profile_id,id,field,value_json,authority,provenance) VALUES(?,?,?,?,?,?)",
            )
            .run(
              row.id,
              factId,
              item.field,
              item.value_json,
              "verified",
              `import:${importId}`,
            );
        this.db
          .prepare(
            "UPDATE profile_import_items SET status=? WHERE import_id=? AND fact_id=?",
          )
          .run(decision, importId, factId);
      }
      const unresolved = (
        this.db
          .prepare(
            "SELECT count(*) AS n FROM profile_import_items WHERE import_id=? AND status='staged'",
          )
          .get(importId) as { n: number }
      ).n;
      const accepted = (
        this.db
          .prepare(
            "SELECT count(*) AS n FROM profile_import_items WHERE import_id=? AND status='accepted'",
          )
          .get(importId) as { n: number }
      ).n;
      const status = unresolved
        ? accepted
          ? "partially_accepted"
          : "staged"
        : "resolved";
      this.db
        .prepare("UPDATE profile_imports SET status=? WHERE id=?")
        .run(status, importId);
      this.event(row.id, `import.${decision}`, {
        importId,
        factIds,
        actor: actorIdentity,
      });
      let version;
      if (decision === "accepted")
        version = this.snapshot(row, row.current_version + 1);
      this.db.exec("COMMIT");
      return { status, ...version };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  acceptImport(
    slug: string,
    importId: string,
    factIds: string[],
    actor?: string,
  ) {
    return this.resolveImport(slug, importId, factIds, "accepted", actor);
  }
  rejectImport(
    slug: string,
    importId: string,
    factIds: string[],
    actor?: string,
  ) {
    return this.resolveImport(slug, importId, factIds, "rejected", actor);
  }

  validate(slug: string, purpose: Readiness) {
    const profile = this.show(slug);
    const fields = new Set(
      profile.facts
        .filter((fact) => fact.authority === "verified")
        .map((fact) => fact.field),
    );
    const required: Record<Readiness, string[]> = {
      resume: ["identity.name"],
      scan: [],
      apply: [
        "identity.name",
        "identity.email",
        "legal.work_authorized",
        "legal.requires_sponsorship",
      ],
    };
    const missing = required[purpose].filter((field) => !fields.has(field));
    return { ready: missing.length === 0, missing };
  }

  readiness(slug: string, purpose: Readiness, applicationEnabled = false) {
    if (!readinessPurposes.includes(purpose))
      throw new Error("readiness purpose must be resume, scan, or apply");
    const profile = this.show(slug);
    const currentAnswers = this.showVersion(slug, profile.version).answers;
    const acceptedAuthority = [
      ...new Set(
        profile.facts
          .filter((fact) => fact.authority === "verified")
          .map((fact) => fact.field),
      ),
    ].sort();
    const accepted = new Set(acceptedAuthority);
    const factualRequirements: Record<Readiness, string[]> = {
      resume: ["identity.name"],
      scan: [],
      apply: ["identity.name", "identity.email"],
    };
    const confirmedAnswerRequirements: Record<Readiness, string[]> = {
      resume: [],
      scan: [],
      apply: ["legal.requires_sponsorship", "legal.work_authorized"],
    };
    const missingAuthoritativeFacts = factualRequirements[purpose].filter(
      (field) => !accepted.has(field),
    );
    const missingConfirmedAnswers = confirmedAnswerRequirements[purpose].filter(
      (field) => {
        const answer = currentAnswers[field];
        if (answer && "value" in answer)
          return (
            answer.value === undefined ||
            (typeof answer.value === "string" && !answer.value.trim()) ||
            !answer.provenance.trim()
          );
        return !accepted.has(field);
      },
    );
    const stagedUnverified = (
      this.db
        .prepare(
          `SELECT i.id AS import_id,item.fact_id,item.field,item.status
             FROM profile_imports i
             JOIN profile_import_items item ON item.import_id=i.id
            WHERE i.profile_id=? AND item.status='staged'
            ORDER BY item.field,item.fact_id`,
        )
        .all(profile.id) as Array<{
        import_id: string;
        fact_id: string;
        field: string;
        status: string;
      }>
    ).map((item) => ({
      importId: item.import_id,
      factId: item.fact_id,
      field: item.field,
      status: item.status,
      authority: "staged" as const,
    }));
    const authority = this.verifyVersion(slug, profile.version);
    const blockers: string[] = [];
    if (profile.status === "archived") blockers.push("profile_archived");
    if (!authority.valid) blockers.push("invalid_profile_authority");
    if (missingAuthoritativeFacts.length)
      blockers.push("missing_authoritative_facts");
    if (missingConfirmedAnswers.length)
      blockers.push("missing_confirmed_answers");
    if (purpose === "apply" && !applicationEnabled)
      blockers.push("applications_disabled");
    return {
      purpose,
      ready: blockers.length === 0,
      profile: {
        id: profile.id,
        slug: profile.slug,
        status: profile.status,
        version: profile.version,
        manifestHash: profile.manifestHash,
      },
      authority,
      acceptedAuthority,
      stagedUnverified,
      missingAuthoritativeFacts,
      missingConfirmedAnswers,
      missing: [...missingAuthoritativeFacts, ...missingConfirmedAnswers],
      application: { enabled: applicationEnabled },
      blockers,
    };
  }

  async migrateLegacyCandidate(
    slug: string,
    targetRole: string,
    candidatePath: string,
    resumePath: string,
  ) {
    const resume = await readFile(resumePath, "utf8");
    if (!resume.trim()) throw new Error("legacy resume is invalid or empty");
    if (
      resume.trim() ===
      "# Example Candidate\n\nReplace this file with a truthful master resume."
    )
      throw new Error("legacy resume contains the setup placeholder");
    const source = candidateSchema.parse(
      YAML.parse(await readFile(candidatePath, "utf8")),
    );
    const identityName = source.identity.name.trim();
    const identityEmail = source.identity.email.trim().toLowerCase();
    const authorizationCountries = source.workAuthorization.countries.map(
      (country) => country.trim(),
    );
    if (
      identityName.toLowerCase() === "example candidate" ||
      identityEmail === "candidate@example.com"
    )
      throw new Error("legacy candidate contains setup placeholder identity");
    if (!identityName || !identityEmail)
      throw new Error("legacy candidate contains invalid identity authority");
    if (
      authorizationCountries.length === 0 ||
      authorizationCountries.some((country) => !country)
    )
      throw new Error(
        "legacy candidate must declare valid work authorization countries",
      );
    this.create(slug, targetRole);
    const facts: ProfileFact[] = [
      {
        id: "identity-name",
        field: "identity.name",
        value: identityName,
        authority: "verified",
        provenance: "legacy-v0.1",
      },
      {
        id: "identity-email",
        field: "identity.email",
        value: identityEmail,
        authority: "verified",
        provenance: "legacy-v0.1",
      },
      {
        id: "work-authorized",
        field: "legal.work_authorized",
        value: true,
        authority: "verified",
        provenance: "legacy-v0.1",
      },
      {
        id: "requires-sponsorship",
        field: "legal.requires_sponsorship",
        value: source.workAuthorization.requiresSponsorship,
        authority: "verified",
        provenance: "legacy-v0.1",
      },
    ];
    const row = this.row(slug);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.db.prepare(
        "INSERT INTO profile_facts(profile_id,id,field,value_json,authority,provenance) VALUES(?,?,?,?,?,?)",
      );
      for (const fact of facts)
        insert.run(
          row.id,
          fact.id,
          fact.field,
          JSON.stringify(fact.value),
          fact.authority,
          fact.provenance,
        );
      this.event(row.id, "profile.migrated", { source: "v0.1" });
      const result = this.snapshot(row, row.current_version + 1);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
