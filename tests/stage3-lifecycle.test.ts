import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { Store } from "../src/store.js";

const run = (root: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", root, ...args],
    { cwd: process.cwd(), encoding: "utf8" },
  );

const sha256 = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");

const addFact = (
  root: string,
  id: string,
  field: string,
  value: string,
  ...extra: string[]
) => {
  const result = run(
    root,
    "profile",
    "fact",
    "add",
    "platform",
    "--id",
    id,
    "--field",
    field,
    "--value",
    value,
    "--provenance",
    "review:synthetic",
    ...extra,
  );
  assert.equal(result.status, 0, result.stderr);
};

test("Stage 3 public lifecycle preserves immutable evidence-grounded resume artifacts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage3-"));
  let result = run(
    root,
    "profile",
    "create",
    "platform",
    "--target",
    "Platform Director",
  );
  assert.equal(result.status, 0, result.stderr);
  addFact(root, "name", "identity.name", "Synthetic Candidate");
  addFact(
    root,
    "scope",
    "resume.experience",
    "Led four synthetic services.",
    "--allowed-variants",
    JSON.stringify(["Directed four synthetic services."]),
    "--prohibited-inferences",
    JSON.stringify(["global"]),
  );

  result = run(root, "resume", "build", "--profile", "platform");
  assert.equal(result.status, 0, result.stderr);
  const master = JSON.parse(result.stdout) as {
    directory: string;
    markdownPath: string;
    pdfPath: string;
    claimAuditPath: string;
    omissionsPath: string;
    manifestPath: string;
  };
  const masterBytes = {
    markdown: await readFile(master.markdownPath),
    pdf: await readFile(master.pdfPath),
    audit: await readFile(master.claimAuditPath),
    omissions: await readFile(master.omissionsPath),
    manifest: await readFile(master.manifestPath),
  };
  assert.equal(masterBytes.pdf.subarray(0, 5).toString(), "%PDF-");
  const masterManifest = JSON.parse(masterBytes.manifest.toString());
  assert.equal(masterManifest.files["resume.md"], sha256(masterBytes.markdown));
  assert.equal(masterManifest.files["resume.pdf"], sha256(masterBytes.pdf));
  assert.equal(
    masterManifest.files["claim-audit.json"],
    sha256(masterBytes.audit),
  );
  assert.equal(
    masterManifest.files["omissions.json"],
    sha256(masterBytes.omissions),
  );
  assert.match(masterManifest.artifactHash, /^[a-f0-9]{64}$/);

  const db = new Store(path.join(root, "jobscan.db"));
  db.upsertJob({
    id: "fixture:stage3:1",
    provider: "fixture",
    sourceKey: "stage3",
    title: "Platform Director",
    company: "Synthetic Systems",
    canonicalUrl: "https://example.test/jobs/stage3-1",
    description: [
      "Directed four synthetic services.",
      "global platform leadership",
      "Kubernetes",
    ].join("\n"),
    locations: [],
  });
  db.close();

  result = run(
    root,
    "resume",
    "tailor",
    "--profile",
    "platform",
    "--job",
    "fixture:stage3:1",
  );
  assert.equal(result.status, 0, result.stderr);
  const tailored = JSON.parse(result.stdout) as typeof master;
  const tailoredManifest = JSON.parse(
    await readFile(tailored.manifestPath, "utf8"),
  );
  const audit = JSON.parse(await readFile(tailored.claimAuditPath, "utf8"));
  const omissions = JSON.parse(await readFile(tailored.omissionsPath, "utf8"));
  assert.deepEqual(
    audit.claims.map(
      (claim: { text: string; evidenceIds: string[]; boundary: string }) => ({
        text: claim.text,
        evidenceIds: claim.evidenceIds,
        boundary: claim.boundary,
      }),
    ),
    [
      {
        text: "Synthetic Candidate",
        evidenceIds: ["name"],
        boundary: "exact",
      },
      {
        text: "Directed four synthetic services.",
        evidenceIds: ["scope"],
        boundary: "permitted_variant",
      },
    ],
  );
  assert.deepEqual(omissions.omissions, [
    {
      requirement: "global platform leadership",
      reason: "prohibited_inference",
    },
    { requirement: "Kubernetes", reason: "unsupported" },
  ]);
  assert.equal(tailoredManifest.kind, "exact-job");
  assert.equal(tailoredManifest.job.id, "fixture:stage3:1");
  assert.match(tailoredManifest.job.contentHash, /^[a-f0-9]{64}$/);
  const tailoredBytes = {
    markdown: await readFile(tailored.markdownPath),
    pdf: await readFile(tailored.pdfPath),
    audit: await readFile(tailored.claimAuditPath),
    omissions: await readFile(tailored.omissionsPath),
    manifest: await readFile(tailored.manifestPath),
  };

  for (const [name, before] of Object.entries(masterBytes)) {
    const artifactPath =
      name === "markdown"
        ? master.markdownPath
        : name === "pdf"
          ? master.pdfPath
          : name === "audit"
            ? master.claimAuditPath
            : name === "omissions"
              ? master.omissionsPath
              : master.manifestPath;
    assert.deepEqual(await readFile(artifactPath), before);
  }

  result = run(
    root,
    "profile",
    "fact",
    "amend",
    "platform",
    "scope",
    "--value",
    "Led five changed synthetic services.",
    "--provenance",
    "owner:correction",
  );
  assert.equal(result.status, 0, result.stderr);
  for (const [name, before] of Object.entries(masterBytes)) {
    const artifactPath =
      name === "markdown"
        ? master.markdownPath
        : name === "pdf"
          ? master.pdfPath
          : name === "audit"
            ? master.claimAuditPath
            : name === "omissions"
              ? master.omissionsPath
              : master.manifestPath;
    assert.deepEqual(await readFile(artifactPath), before);
  }
  for (const [name, before] of Object.entries(tailoredBytes)) {
    const artifactPath =
      name === "markdown"
        ? tailored.markdownPath
        : name === "pdf"
          ? tailored.pdfPath
          : name === "audit"
            ? tailored.claimAuditPath
            : name === "omissions"
              ? tailored.omissionsPath
              : tailored.manifestPath;
    assert.deepEqual(await readFile(artifactPath), before);
  }

  result = run(root, "resume", "verify", "--artifact", master.directory);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).valid, true);
  result = run(root, "resume", "verify", "--artifact", tailored.directory);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).valid, true);

  await writeFile(tailored.markdownPath, "tampered\n");
  result = run(root, "resume", "verify", "--artifact", tailored.directory);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    valid: false,
    invalidFiles: ["resume.md"],
  });
});
