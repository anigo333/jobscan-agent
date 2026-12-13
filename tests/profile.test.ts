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
    await readFile(path.join(root, "profiles", alpha.id, "profile.yaml"), "utf8"),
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
  profiles.acceptImport("platform", staged.id, ["name"]);
  assert.equal(profiles.show("platform").facts[0]?.authority, "verified");
  assert.equal(
    profiles.listImports("platform")[0]?.status,
    "partially_accepted",
  );
  profiles.rejectImport("platform", staged.id, ["email"]);
  assert.equal(profiles.listImports("platform")[0]?.status, "resolved");
  assert.throws(
    () => profiles.acceptImport("platform", staged.id, ["email"]),
    /rejected/,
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
    profiles.migrateLegacyCandidate("legacy", "Engineering", candidate),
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
  );
  assert.equal(migrated.version, 2);
  assert.equal(profiles.validate("legacy", "apply").ready, true);
  profiles.close();
});

test("legacy v0.1 migration rejects missing work-authorization authority", async () => {
  const { root, profiles } = await profileStore();
  const candidate = path.join(root, "candidate.yaml");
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
    profiles.migrateLegacyCandidate("legacy", "Engineering", candidate),
    /work authorization countries/,
  );
  assert.equal(profiles.list().length, 0);
  profiles.close();
});
