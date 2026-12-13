import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as YAML from "yaml";
import { ProfileStore } from "../src/onboarding/profiles.js";

async function profileStore() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-profiles-"));
  return { root, profiles: new ProfileStore(root) };
}

test("named profiles stay isolated and immutable fact amendments retain prior manifests", async () => {
  const { root, profiles } = await profileStore();
  const platform = profiles.create("platform", "Platform Director");
  profiles.create("security", "Security Director");
  const v2 = profiles.addFact("platform", {
    id: "fact-role",
    field: "experience.summary",
    value: "Led a synthetic platform team",
    authority: "verified",
    provenance: "owner",
  });
  profiles.addFact("security", {
    id: "fact-role",
    field: "experience.summary",
    value: "Led a synthetic security team",
    authority: "verified",
    provenance: "owner",
  });
  const before = await readFile(
    path.join(
      root,
      "profiles",
      platform.id,
      "versions",
      String(v2.version),
      "manifest.json",
    ),
    "utf8",
  );
  const v3 = profiles.amendFact(
    "platform",
    "fact-role",
    "Led two synthetic platform teams",
  );
  const after = await readFile(
    path.join(
      root,
      "profiles",
      platform.id,
      "versions",
      String(v2.version),
      "manifest.json",
    ),
    "utf8",
  );
  assert.equal(after, before);
  assert.notEqual(v3.manifestHash, v2.manifestHash);
  assert.equal(
    profiles.show("platform").facts[0]?.value,
    "Led two synthetic platform teams",
  );
  assert.equal(
    profiles.show("security").facts[0]?.value,
    "Led a synthetic security team",
  );
  assert.throws(() =>
    profiles
      .raw()
      .prepare("UPDATE profile_versions SET manifest_hash='tampered'")
      .run(),
  );
  profiles.close();
});

test("fact mutations append identity-bound evidence revisions and verifiable profile versions", async () => {
  const { root, profiles } = await profileStore();
  const platform = profiles.create("platform", "Platform Director");
  profiles.create("security", "Security Director");
  const added = profiles.addFact("platform", {
    id: "scope",
    field: "experience.scope",
    value: "One synthetic service",
    authority: "verified",
    provenance: "owner:platform",
  });
  const amended = profiles.amendFact(
    "platform",
    "scope",
    "Two synthetic services",
    "owner:platform-correction",
  );
  const superseded = profiles.supersedeFact("platform", "scope", {
    id: "platform-scope",
    field: "experience.scope",
    value: "Three synthetic services",
    authority: "verified",
    provenance: "owner:platform-supersession",
  });
  assert.equal(added.version, 2);
  assert.equal(amended.version, 3);
  assert.equal(superseded.version, 4);
  assert.equal(
    profiles.showVersion("platform", 2).facts[0]?.value,
    "One synthetic service",
  );
  assert.equal(
    profiles.showVersion("platform", 3).facts[0]?.value,
    "Two synthetic services",
  );
  assert.equal(
    profiles.showVersion("platform", 4).facts[0]?.id,
    "platform-scope",
  );

  assert.equal(profiles.verifyVersion("platform", 2).valid, true);
  assert.equal(profiles.verifyVersion("platform", 3).valid, true);
  assert.equal(profiles.verifyVersion("platform", 4).valid, true);
  assert.deepEqual(profiles.show("security").facts, []);
  const revisions = profiles
    .raw()
    .prepare(
      "SELECT profile_id,fact_id,revision,state,provenance FROM profile_fact_revisions ORDER BY id",
    )
    .all() as Array<Record<string, unknown>>;
  assert.deepEqual(
    revisions.map((revision) => ({
      fact_id: revision.fact_id,
      revision: revision.revision,
      state: revision.state,
      provenance: revision.provenance,
    })),
    [
      {
        fact_id: "scope",
        revision: 1,
        state: "active",
        provenance: "owner:platform",
      },
      {
        fact_id: "scope",
        revision: 2,
        state: "active",
        provenance: "owner:platform-correction",
      },
      {
        fact_id: "scope",
        revision: 3,
        state: "superseded",
        provenance: "owner:platform-correction",
      },
      {
        fact_id: "platform-scope",
        revision: 1,
        state: "active",
        provenance: "owner:platform-supersession",
      },
    ],
  );
  assert.ok(revisions.every((revision) => revision.profile_id === platform.id));
  assert.throws(() =>
    profiles
      .raw()
      .prepare("UPDATE profile_fact_revisions SET value_json='\"tampered\"'")
      .run(),
  );
  assert.throws(
    () => profiles.amendFact("platform", "missing", "value"),
    /fact not found/,
  );
  assert.throws(
    () =>
      profiles.supersedeFact("platform", "platform-scope", {
        id: "platform-scope",
        field: "experience.scope",
        value: "Invalid same-id transition",
        authority: "verified",
        provenance: "owner:platform",
      }),
    /replacement fact id must differ/,
  );
  profiles.archive("platform");
  assert.throws(
    () =>
      profiles.addFact("platform", {
        id: "archived",
        field: "experience.archived",
        value: true,
        authority: "verified",
        provenance: "owner:platform",
      }),
    /archived profile/,
  );
  assert.throws(
    () => profiles.amendFact("platform", "platform-scope", "blocked"),
    /archived profile/,
  );
  assert.throws(
    () =>
      profiles.supersedeFact("platform", "platform-scope", {
        id: "blocked",
        field: "experience.scope",
        value: "Blocked",
        authority: "verified",
        provenance: "owner:platform",
      }),
    /archived profile/,
  );
  await writeFile(
    path.join(root, "profiles", platform.id, "versions", "2", "manifest.json"),
    "{}\n",
  );
  assert.deepEqual(profiles.verifyVersion("platform", 2), {
    valid: false,
    databaseValid: true,
    artifactValid: false,
  });
  profiles.close();
});

test("superseding evidence preserves ownership and claim boundaries", async () => {
  const { profiles } = await profileStore();
  profiles.create("platform", "Platform Director");
  profiles.addFact("platform", {
    id: "scope",
    field: "resume.experience",
    value: "One synthetic service",
    authority: "verified",
    provenance: "owner",
  });
  profiles.supersedeFact("platform", "scope", {
    id: "bounded-scope",
    field: "resume.experience",
    value: "Four synthetic services",
    authority: "verified",
    provenance: "owner:bounded",
    ownership: { profile: "platform" },
    allowedVariants: ["Directed four synthetic services"],
    prohibitedInferences: ["global"],
  });
  assert.deepEqual(profiles.show("platform").facts[0], {
    id: "bounded-scope",
    field: "resume.experience",
    value: "Four synthetic services",
    authority: "verified",
    provenance: "owner:bounded",
    ownership: { profile: "platform" },
    allowedVariants: ["Directed four synthetic services"],
    prohibitedInferences: ["global"],
  });
  profiles.close();
});

test("activating a profile versions and persists the prior active profile demotion", async () => {
  const { root, profiles } = await profileStore();
  const alpha = profiles.create("alpha", "Alpha Director");
  const beta = profiles.create("beta", "Beta Director");
  profiles.activate("alpha");
  const alphaActive = JSON.parse(
    await readFile(
      path.join(root, "profiles", alpha.id, "versions", "2", "manifest.json"),
      "utf8",
    ),
  ) as { status?: string };

  profiles.activate("beta");

  const alphaProfile = YAML.parse(
    await readFile(
      path.join(root, "profiles", alpha.id, "profile.yaml"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  const alphaDraft = JSON.parse(
    await readFile(
      path.join(root, "profiles", alpha.id, "versions", "3", "manifest.json"),
      "utf8",
    ),
  ) as { status?: string };
  const betaActive = JSON.parse(
    await readFile(
      path.join(root, "profiles", beta.id, "versions", "2", "manifest.json"),
      "utf8",
    ),
  ) as { status?: string };
  const alphaEvents = profiles
    .raw()
    .prepare("SELECT type FROM profile_events WHERE profile_id=? ORDER BY id")
    .all(alpha.id) as Array<{ type: string }>;

  assert.deepEqual(alphaProfile, {
    schemaVersion: 1,
    id: alpha.id,
    slug: "alpha",
    targetRole: "Alpha Director",
    status: "draft",
    currentVersion: 3,
  });
  assert.equal(alphaActive.status, "active");
  assert.equal(alphaDraft.status, "draft");
  assert.equal(betaActive.status, "active");
  assert.equal(profiles.show("alpha").version, 3);
  assert.equal(profiles.show("alpha").status, "draft");
  assert.equal(profiles.show("beta").status, "active");
  assert.ok(alphaEvents.some((event) => event.type === "profile.deactivated"));
  profiles.close();
});

test("imports stay staged until explicit fact acceptance and rejection is final", async () => {
  const { root, profiles } = await profileStore();
  profiles.create("platform", "Platform Director");
  const importFile = path.join(root, "synthetic-import.yaml");
  await writeFile(
    importFile,
    YAML.stringify({
      synthetic: true,
      facts: [
        { id: "name", field: "identity.name", value: "Synthetic Candidate" },
        {
          id: "email",
          field: "identity.email",
          value: "candidate@example.test",
        },
      ],
    }),
  );
  const staged = await profiles.stageImport("platform", importFile);
  assert.deepEqual(profiles.show("platform").facts, []);
  assert.equal(profiles.listImports("platform")[0]?.status, "staged");
  profiles.acceptImport("platform", staged.id, ["name"], "owner:platform");
  assert.equal(profiles.show("platform").facts[0]?.authority, "verified");
  assert.equal(
    profiles.listImports("platform")[0]?.status,
    "partially_accepted",
  );
  profiles.rejectImport("platform", staged.id, ["email"], "owner:platform");
  assert.equal(profiles.listImports("platform")[0]?.status, "resolved");
  assert.throws(
    () =>
      profiles.acceptImport("platform", staged.id, ["email"], "owner:platform"),
    /already resolved/,
  );
  profiles.close();
});

test("readiness distinguishes resume, scan, and missing authoritative apply answers", async () => {
  const { profiles } = await profileStore();
  profiles.create("platform", "Platform Director");
  profiles.activate("platform");
  profiles.addFact("platform", {
    id: "name",
    field: "identity.name",
    value: "Synthetic Candidate",
    authority: "verified",
    provenance: "owner",
  });
  assert.deepEqual(profiles.validate("platform", "resume"), {
    ready: true,
    missing: [],
  });
  assert.deepEqual(profiles.validate("platform", "scan"), {
    ready: true,
    missing: [],
  });
  const apply = profiles.validate("platform", "apply");
  assert.equal(apply.ready, false);
  assert.ok(apply.missing.includes("identity.email"));
  assert.ok(apply.missing.includes("legal.work_authorized"));
  assert.ok(apply.missing.includes("legal.requires_sponsorship"));
  profiles.close();
});

test("profile artifacts use private POSIX permissions where supported", async (t) => {
  if (process.platform === "win32")
    return t.skip("POSIX modes are unavailable on Windows");
  const { root, profiles } = await profileStore();
  const profile = profiles.create("platform", "Platform Director");
  profiles.close();
  const directory = path.join(root, "profiles", profile.id);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal(
    (await stat(path.join(directory, "profile.yaml"))).mode & 0o777,
    0o600,
  );
  assert.equal(
    (await stat(path.join(directory, "versions", "1", "manifest.json"))).mode &
      0o777,
    0o600,
  );
});

test("legacy v0.1 candidate migration is explicit and rejects setup placeholders", async () => {
  const { root, profiles } = await profileStore();
  const candidate = path.join(root, "candidate.yaml");
  const resume = path.join(root, "resume.md");
  await writeFile(resume, "# Synthetic Candidate\n\nSynthetic experience.\n");
  await writeFile(
    candidate,
    YAML.stringify({
      version: 1,
      identity: { name: "Example Candidate", email: "candidate@example.com" },
      workAuthorization: { countries: ["US"], requiresSponsorship: false },
      locations: { countries: ["US"], remote: true, relocation: false },
      approvedAnswers: {},
    }),
  );
  await assert.rejects(
    profiles.migrateLegacyCandidate("legacy", "Engineering", candidate, resume),
    /placeholder/,
  );
  assert.equal(profiles.list().length, 0);
  await writeFile(
    candidate,
    YAML.stringify({
      version: 1,
      identity: {
        name: "Synthetic Candidate",
        email: "candidate@example.test",
      },
      workAuthorization: { countries: ["US"], requiresSponsorship: false },
      locations: { countries: ["US"], remote: true, relocation: false },
      approvedAnswers: {},
    }),
  );
  const migrated = await profiles.migrateLegacyCandidate(
    "legacy",
    "Engineering",
    candidate,
    resume,
  );
  assert.equal(migrated.version, 2);
  assert.equal(profiles.validate("legacy", "apply").ready, true);
  profiles.close();
});

test("legacy v0.1 migration rejects missing work-authorization authority", async () => {
  const { root, profiles } = await profileStore();
  const candidate = path.join(root, "candidate.yaml");
  const resume = path.join(root, "resume.md");
  await writeFile(resume, "# Synthetic Candidate\n\nSynthetic experience.\n");
  await writeFile(
    candidate,
    YAML.stringify({
      version: 1,
      identity: {
        name: "Synthetic Candidate",
        email: "candidate@example.test",
      },
      workAuthorization: { countries: [], requiresSponsorship: false },
      locations: { countries: ["US"], remote: true, relocation: false },
      approvedAnswers: {},
    }),
  );

  await assert.rejects(
    profiles.migrateLegacyCandidate("legacy", "Engineering", candidate, resume),
    /work authorization countries/,
  );
  assert.equal(profiles.list().length, 0);
  profiles.close();
});

test("legacy v0.1 migration rejects the exact scaffold resume placeholder", async () => {
  const { root, profiles } = await profileStore();
  const candidate = path.join(root, "candidate.yaml");
  const resume = path.join(root, "resume.md");
  await writeFile(
    candidate,
    YAML.stringify({
      version: 1,
      identity: {
        name: "Synthetic Candidate",
        email: "candidate@example.test",
      },
      workAuthorization: {
        countries: ["US"],
        requiresSponsorship: false,
      },
      locations: { countries: ["US"], remote: true, relocation: false },
      approvedAnswers: {},
    }),
  );
  await writeFile(
    resume,
    "# Example Candidate\n\nReplace this file with a truthful master resume.\n",
  );

  await assert.rejects(
    profiles.migrateLegacyCandidate("legacy", "Engineering", candidate, resume),
    /resume.*placeholder/,
  );
  assert.equal(profiles.list().length, 0);
  profiles.close();
});

test("synthetic imports stage deterministically for inspection without becoming authoritative", async () => {
  const { root, profiles } = await profileStore();
  profiles.create("platform", "Platform Director");
  assert.throws(
    () =>
      profiles.addFact("platform", {
        id: "bypass",
        field: "identity.name",
        value: "Unreviewed Candidate",
        authority: "staged",
        provenance: "bypass",
      }),
    /verified explicitly/,
  );
  const source = path.join(root, "synthetic-import.yaml");
  await writeFile(
    source,
    YAML.stringify({
      synthetic: true,
      facts: [
        {
          id: "identity-name",
          field: "identity.name",
          value: "Synthetic Candidate",
        },
      ],
    }),
  );

  const first = await profiles.stageImport("platform", source);
  const second = await profiles.stageImport("platform", source);
  assert.equal(first.id, second.id);
  assert.deepEqual(profiles.showImport("platform", first.id), {
    id: first.id,
    profileId: profiles.show("platform").id,
    sourceHash: first.sourceHash,
    status: "staged",
    items: [
      {
        factId: "identity-name",
        field: "identity.name",
        value: "Synthetic Candidate",
        status: "staged",
      },
    ],
  });
  assert.deepEqual(profiles.show("platform").facts, []);
  assert.deepEqual(profiles.validate("platform", "resume"), {
    ready: false,
    missing: ["identity.name"],
  });
  await assert.rejects(
    profiles.stageImport("missing", source),
    /profile not found/,
  );
  const malformed = path.join(root, "malformed-import.yaml");
  await writeFile(
    malformed,
    YAML.stringify({
      facts: [{ id: "unsafe", field: "identity.name", value: "Unsafe" }],
    }),
  );
  await assert.rejects(
    profiles.stageImport("platform", malformed),
    /synthetic/,
  );
  profiles.close();
});

test("import disposition is identity-bound, profile-isolated, final, and immutable", async () => {
  const { root, profiles } = await profileStore();
  profiles.create("platform", "Platform Director");
  profiles.create("security", "Security Director");
  const source = path.join(root, "disposition-import.yaml");
  await writeFile(
    source,
    YAML.stringify({
      synthetic: true,
      facts: [
        { id: "name", field: "identity.name", value: "Synthetic Candidate" },
        {
          id: "email",
          field: "identity.email",
          value: "candidate@example.test",
        },
      ],
    }),
  );
  const staged = await profiles.stageImport("platform", source);

  assert.throws(
    () => profiles.acceptImport("platform", staged.id, ["name"], ""),
    /actor identity is required/,
  );
  assert.throws(
    () =>
      profiles.acceptImport("security", staged.id, ["name"], "owner:security"),
    /import not found for profile/,
  );
  profiles.acceptImport("platform", staged.id, ["name"], "owner:platform");
  profiles.rejectImport("platform", staged.id, ["email"], "owner:platform");
  assert.throws(
    () =>
      profiles.rejectImport("platform", staged.id, ["email"], "owner:platform"),
    /already resolved/,
  );
  const events = profiles
    .raw()
    .prepare(
      "SELECT type,payload_json FROM profile_events WHERE profile_id=? AND type LIKE 'import.%' ORDER BY id",
    )
    .all(profiles.show("platform").id) as Array<{
    type: string;
    payload_json: string;
  }>;
  assert.deepEqual(
    events.map((event) => ({
      type: event.type,
      ...JSON.parse(event.payload_json),
    })),
    [
      {
        type: "import.staged",
        importId: staged.id,
        sourceHash: staged.sourceHash,
        count: 2,
      },
      {
        type: "import.accepted",
        importId: staged.id,
        factIds: ["name"],
        actor: "owner:platform",
      },
      {
        type: "import.rejected",
        importId: staged.id,
        factIds: ["email"],
        actor: "owner:platform",
      },
    ],
  );
  assert.throws(() =>
    profiles
      .raw()
      .prepare("DELETE FROM profile_import_items WHERE import_id=?")
      .run(staged.id),
  );
  profiles.close();
});

test("archived profiles fail closed before staging or resolving imports", async () => {
  const { root, profiles } = await profileStore();
  profiles.create("platform", "Platform Director");
  const source = path.join(root, "archived-import.yaml");
  await writeFile(
    source,
    YAML.stringify({
      synthetic: true,
      facts: [
        { id: "name", field: "identity.name", value: "Synthetic Candidate" },
      ],
    }),
  );
  const staged = await profiles.stageImport("platform", source);
  profiles.archive("platform");

  await assert.rejects(profiles.stageImport("platform", source), /archived/);
  assert.throws(
    () => profiles.acceptImport("platform", staged.id, ["name"], "owner:test"),
    /archived/,
  );
  assert.deepEqual(profiles.show("platform").facts, []);
  assert.equal(
    profiles.showImport("platform", staged.id).items[0]?.status,
    "staged",
  );
  assert.equal(profiles.listImports("platform").length, 1);
  profiles.close();
});
