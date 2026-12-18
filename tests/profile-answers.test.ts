import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as YAML from "yaml";
import { AuthoritativeAnswers } from "../src/application/answers.js";
import { ProfileStore } from "../src/onboarding/profiles.js";

async function profileStore() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-answer-authority-"));
  return { root, profiles: new ProfileStore(root) };
}

test("profile versions freeze schema-validated answers in exact semantic namespaces", async () => {
  const { root, profiles } = await profileStore();
  const profile = profiles.create("synthetic", "Synthetic Director");
  const firstManifestPath = path.join(
    root,
    "profiles",
    profile.id,
    "versions",
    "1",
    "manifest.json",
  );
  const firstManifest = await readFile(firstManifestPath, "utf8");
  const firstDatabaseManifest = profiles
    .raw()
    .prepare(
      "SELECT manifest_hash,manifest_json FROM profile_versions WHERE profile_id=? AND version=1",
    )
    .get(profile.id) as { manifest_hash: string; manifest_json: string };

  const v2 = profiles.setAnswers("synthetic", {
    "identity.display_name": { value: "Synthetic Candidate", provenance: "owner" },
    "contact.email": { value: "candidate@example.test", provenance: "owner" },
    "legal.requires_sponsorship": { value: false, provenance: "owner" },
    "eeo.years_experience": { value: 0, provenance: "owner" },
    "application.salary": { policy: "ask_each_time" },
  });

  assert.deepEqual(profiles.showVersion("synthetic", 1).answers, {});
  assert.equal(
    profiles.showVersion("synthetic", v2.version).answers["contact.email"]?.value,
    "candidate@example.test",
  );
  assert.equal(await readFile(firstManifestPath, "utf8"), firstManifest);
  assert.deepEqual(
    profiles
      .raw()
      .prepare(
        "SELECT manifest_hash,manifest_json FROM profile_versions WHERE profile_id=? AND version=1",
      )
      .get(profile.id),
    firstDatabaseManifest,
  );
  assert.throws(
    () =>
      profiles.setAnswers("synthetic", {
        unsupported: { value: true, provenance: "owner" },
      }),
    /semantic answer key/i,
  );
  profiles.close();
});

test("version-bound answers block missing authority and preserve false and zero", async () => {
  const { profiles } = await profileStore();
  profiles.create("synthetic", "Synthetic Director");
  const oldVersion = profiles.show("synthetic").version;
  const next = profiles.setAnswers("synthetic", {
    "legal.requires_sponsorship": { value: false, provenance: "owner" },
    "application.years": { value: 0, provenance: "owner" },
    "application.blank": { value: "   ", provenance: "owner" },
    "application.no_provenance": { value: "known", provenance: "   " },
  });

  const oldAnswers = new AuthoritativeAnswers({
    facts: profiles.showVersion("synthetic", oldVersion).answers,
    evidence: {},
  });
  const answers = new AuthoritativeAnswers({
    facts: profiles.showVersion("synthetic", next.version).answers,
    evidence: {},
  });
  assert.equal(oldAnswers.resolveFact("legal.requires_sponsorship").status, "blocked_missing_fact");
  assert.equal(answers.fact("legal.requires_sponsorship"), false);
  assert.equal(answers.fact("application.years"), 0);
  assert.equal(answers.resolveFact("application.blank").status, "blocked_missing_fact");
  assert.equal(answers.resolveFact("application.no_provenance").status, "blocked_missing_fact");
  profiles.close();
});

test("sensitive answer policies return explicit fail-closed typed outcomes", () => {
  const answers = new AuthoritativeAnswers({
    facts: {
      "eeo.disability": { policy: "ask_each_time" },
      "legal.export_control": { policy: "block_if_unknown" },
    },
    evidence: {},
  });

  assert.deepEqual(answers.resolveFact("eeo.disability"), {
    status: "ask_each_time",
    policy: "ask_each_time",
    key: "eeo.disability",
  });
  assert.deepEqual(answers.resolveFact("legal.export_control"), {
    status: "block_if_unknown",
    policy: "block_if_unknown",
    key: "legal.export_control",
  });
});

test("answer artifacts are private and missing application authority blocks readiness", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX modes are unavailable on Windows");
  const { root, profiles } = await profileStore();
  const profile = profiles.create("synthetic", "Synthetic Director");
  const profileRoot = path.join(root, "profiles", profile.id);
  assert.equal((await stat(path.join(profileRoot, "answers.yaml"))).mode & 0o777, 0o600);
  assert.equal(
    (await stat(path.join(profileRoot, "versions", "1", "manifest.json"))).mode & 0o777,
    0o600,
  );
  assert.deepEqual(YAML.parse(await readFile(path.join(profileRoot, "answers.yaml"), "utf8")), {
    schemaVersion: 1,
    answers: {},
  });
  const readiness = profiles.readiness("synthetic", "apply", true);
  assert.equal(readiness.ready, false);
  assert.ok(readiness.missingConfirmedAnswers.includes("legal.work_authorized"));
  assert.ok(readiness.missingConfirmedAnswers.includes("legal.requires_sponsorship"));
  profiles.close();
});

test("private employer overlays may add optional answers but cannot override frozen authority", async () => {
  const { root, profiles } = await profileStore();
  const profile = profiles.create("synthetic", "Synthetic Director");
  const version = profiles.setAnswers("synthetic", {
    "contact.email": { value: "candidate@example.test", provenance: "owner" },
  }).version;

  profiles.setEmployerAnswers("synthetic", "synthetic-co", {
    "application.referral": { value: "Synthetic referral", provenance: "owner" },
  });
  assert.deepEqual(profiles.answersForVersion("synthetic", version, "synthetic-co"), {
    "contact.email": { value: "candidate@example.test", provenance: "owner" },
    "application.referral": { value: "Synthetic referral", provenance: "owner" },
  });
  assert.throws(
    () =>
      profiles.setEmployerAnswers("synthetic", "synthetic-co", {
        "contact.email": { value: "other@example.test", provenance: "employer" },
      }),
    /cannot override frozen generic authority/i,
  );
  assert.equal(
    (await stat(
      path.join(
        root,
        "profiles",
        profile.id,
        "employers",
        "synthetic-co",
        "answers.yaml",
      ),
    )).mode & 0o777,
    0o600,
  );
  profiles.close();
});