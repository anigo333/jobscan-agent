import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { ProfileStore, type ProfileFact } from "../onboarding/profiles.js";

const jobSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9._:-]+$/, "invalid job id"),
  title: z.string().min(1),
  company: z.string().min(1),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  requirements: z.array(z.string().min(1)),
});

type JobEvidence = z.infer<typeof jobSchema>;
type ArtifactKind = "master" | "exact-job";

type StoredJob = {
  id: string;
  title: string;
  company: string;
  canonicalUrl: string;
  requisition?: string;
  description: string;
};

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

export function evidenceForStoredJob(job: StoredJob): JobEvidence {
  const content = {
    id: job.id,
    title: job.title,
    company: job.company,
    canonicalUrl: job.canonicalUrl,
    requisition: job.requisition,
    description: job.description,
  };
  return jobSchema.parse({
    id: job.id,
    title: job.title,
    company: job.company,
    contentHash: sha256(JSON.stringify(content)),
    requirements: job.description
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  });
}

function privateDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(directory, 0o700);
}

function privateFile(file: string, value: string | Buffer) {
  writeFileSync(file, value, { flag: "wx", mode: 0o600 });
  if (process.platform !== "win32") chmodSync(file, 0o600);
}

function pdfEscape(value: string) {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)");
}

function renderPdf(markdown: string) {
  const lines = markdown
    .split("\n")
    .filter(Boolean)
    .slice(0, 45)
    .map((line) => line.replace(/^#+\s*/, "").replace(/^-\s*/, "- "));
  const text = lines
    .map((line, index) => `${index ? "0 -14 Td " : ""}(${pdfEscape(line)}) Tj`)
    .join("\n");
  const stream = `BT /F1 10 Tf 54 738 Td\n${text}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

function claimText(fact: ProfileFact) {
  if (typeof fact.value === "string") return fact.value;
  if (Array.isArray(fact.value)) return fact.value.join(", ");
  return String(fact.value);
}

function eligibleFacts(slug: string, facts: ProfileFact[]) {
  return facts.filter(
    (fact) =>
      fact.authority === "verified" &&
      (fact.field === "identity.name" || fact.field.startsWith("resume.")) &&
      (!fact.ownership || fact.ownership.profile === slug),
  );
}

function markdownFor(facts: ProfileFact[], job?: JobEvidence) {
  const name = facts.find((fact) => fact.field === "identity.name");
  const narrative = facts.filter((fact) => fact.field.startsWith("resume."));
  return [
    `# ${name ? claimText(name) : "Verified candidate"}`,
    job ? `\n## ${job.title} — ${job.company}` : "",
    narrative.length ? "\n## Evidence-grounded experience" : "",
    ...narrative.map((fact) => `\n- ${claimText(fact)}`),
    "",
  ].join("\n");
}

function auditFor(slug: string, facts: ProfileFact[]) {
  return {
    schemaVersion: 1,
    claims: facts.map((fact) => ({
      text: claimText(fact),
      field: fact.field,
      evidenceIds: [fact.id],
      provenance: fact.provenance,
      ownership: fact.ownership ?? { profile: slug },
      boundary: "exact",
      permittedVariants: fact.allowedVariants ?? [],
    })),
  };
}

function omissionReport(job: JobEvidence, facts: ProfileFact[]) {
  const evidence = facts.flatMap((fact) => [
    claimText(fact),
    ...(fact.allowedVariants ?? []),
  ]);
  const prohibited = facts.flatMap((fact) => fact.prohibitedInferences ?? []);
  const omissions: Array<{
    requirement: string;
    reason: "prohibited_inference" | "unsupported";
  }> = [];
  for (const requirement of job.requirements) {
    const normalized = requirement.toLowerCase();
    if (
      evidence.some(
        (item) =>
          normalized.includes(item.toLowerCase()) ||
          item.toLowerCase().includes(normalized),
      )
    )
      continue;
    if (prohibited.some((item) => normalized.includes(item.toLowerCase())))
      omissions.push({ requirement, reason: "prohibited_inference" });
    else omissions.push({ requirement, reason: "unsupported" });
  }
  return { schemaVersion: 1, jobId: job.id, omissions };
}

export class ResumeStore {
  constructor(
    private root: string,
    private profiles: ProfileStore,
  ) {}

  private paths(directory: string) {
    return {
      directory,
      markdownPath: path.join(directory, "resume.md"),
      pdfPath: path.join(directory, "resume.pdf"),
      claimAuditPath: path.join(directory, "claim-audit.json"),
      omissionsPath: path.join(directory, "omissions.json"),
      manifestPath: path.join(directory, "manifest.json"),
    };
  }

  private writeArtifact(
    directory: string,
    kind: ArtifactKind,
    slug: string,
    profile: ReturnType<ProfileStore["showVersion"]>,
    facts: ProfileFact[],
    job?: JobEvidence,
  ) {
    if (existsSync(directory))
      throw new Error("resume artifact already exists and is immutable");
    privateDirectory(directory);
    const paths = this.paths(directory);
    const markdown = markdownFor(facts, job);
    const audit = JSON.stringify(auditFor(slug, facts), null, 2) + "\n";
    const omissions =
      JSON.stringify(
        job ? omissionReport(job, facts) : { schemaVersion: 1, omissions: [] },
        null,
        2,
      ) + "\n";
    const pdf = renderPdf(markdown);
    privateFile(paths.markdownPath, markdown);
    privateFile(paths.pdfPath, pdf);
    privateFile(paths.claimAuditPath, audit);
    privateFile(paths.omissionsPath, omissions);
    const manifest = {
      schemaVersion: 1,
      kind,
      profile: {
        id: profile.profileId,
        slug,
        version: profile.version,
        manifestHash: profile.manifestHash,
      },
      ...(job && { job }),
      files: {
        "claim-audit.json": sha256(audit),
        "omissions.json": sha256(omissions),
        "resume.md": sha256(markdown),
        "resume.pdf": sha256(pdf),
      },
    };
    privateFile(paths.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    return paths;
  }

  async buildMaster(slug: string) {
    const current = this.profiles.show(slug);
    const profile = this.profiles.showVersion(slug, current.version);
    if (!this.profiles.verifyVersion(slug, current.version).valid)
      throw new Error("profile authority is invalid");
    const facts = eligibleFacts(slug, profile.facts);
    if (!facts.some((fact) => fact.field === "identity.name"))
      throw new Error("resume requires verified identity.name evidence");
    return this.writeArtifact(
      path.join(
        this.root,
        "resumes",
        profile.profileId,
        "master",
        String(profile.version),
      ),
      "master",
      slug,
      profile,
      facts,
    );
  }

  async tailor(slug: string, rawJob: JobEvidence, attemptId: string) {
    const job = jobSchema.parse(rawJob);
    if (!/^[A-Za-z0-9._-]+$/.test(attemptId))
      throw new Error("invalid attempt id");
    const current = this.profiles.show(slug);
    const profile = this.profiles.showVersion(slug, current.version);
    if (!this.profiles.verifyVersion(slug, current.version).valid)
      throw new Error("profile authority is invalid");
    const facts = eligibleFacts(slug, profile.facts);
    if (!facts.some((fact) => fact.field === "identity.name"))
      throw new Error("resume requires verified identity.name evidence");
    return this.writeArtifact(
      path.join(
        this.root,
        "resumes",
        profile.profileId,
        "jobs",
        job.id,
        attemptId,
      ),
      "exact-job",
      slug,
      profile,
      facts,
      job,
    );
  }

  async tailorStoredJob(slug: string, storedJob: StoredJob) {
    const job = evidenceForStoredJob(storedJob);
    const profile = this.profiles.show(slug);
    const attemptId = `v${profile.version}-${job.contentHash.slice(0, 16)}`;
    const existing = path.join(
      this.root,
      "resumes",
      profile.id,
      "jobs",
      job.id,
      attemptId,
    );
    if (existsSync(existing)) {
      const verified = await this.verify(existing);
      if (!verified.valid)
        throw new Error("existing resume artifact failed verification");
      return this.paths(existing);
    }
    return this.tailor(slug, job, attemptId);
  }

  async showStoredJob(slug: string, storedJob: StoredJob) {
    const job = evidenceForStoredJob(storedJob);
    const profile = this.profiles.show(slug);
    const directory = path.join(
      this.root,
      "resumes",
      profile.id,
      "jobs",
      job.id,
      `v${profile.version}-${job.contentHash.slice(0, 16)}`,
    );
    if (!existsSync(directory))
      throw new Error("resume artifact not found for profile and job");
    const verified = await this.verify(directory);
    if (!verified.valid) throw new Error("resume artifact failed verification");
    return this.paths(directory);
  }

  async verify(artifact: string) {
    const manifestPath =
      path.basename(artifact) === "manifest.json"
        ? artifact
        : path.join(artifact, "manifest.json");
    const directory = path.dirname(manifestPath);
    let manifest: { files?: Record<string, string> };
    try {
      manifest = JSON.parse(
        readFileSync(manifestPath, "utf8"),
      ) as typeof manifest;
    } catch {
      return { valid: false, invalidFiles: ["manifest.json"] };
    }
    if (
      !manifest.files ||
      Object.keys(manifest.files).sort().join(",") !==
        "claim-audit.json,omissions.json,resume.md,resume.pdf"
    )
      return { valid: false, invalidFiles: ["manifest.json"] };
    const invalidFiles = Object.entries(manifest.files ?? {}).flatMap(
      ([name, expected]) => {
        try {
          return sha256(readFileSync(path.join(directory, name))) === expected
            ? []
            : [name];
        } catch {
          return [name];
        }
      },
    );
    return { valid: invalidFiles.length === 0, invalidFiles };
  }
}
