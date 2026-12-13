import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { initHome, loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { startLocalServer } from "../src/server/index.js";

const syntheticJob = {
  id: "fixture:greenhouse:stage8",
  provider: "greenhouse",
  sourceKey: "fixture-board",
  title: "Synthetic Platform Director",
  company: "Example Test Company",
  canonicalUrl: "https://example.test/jobs/stage8",
  requisition: "SYN-8",
  description: "Lead synthetic systems",
  locations: [{ country: "US", remote: true }],
};

async function json(response: Response) {
  return (await response.json()) as Record<string, any>;
}

test("local service rejects a non-loopback bind without explicit configuration", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-public-bind-"));
  await initHome(root);

  await assert.rejects(
    startLocalServer(root, {
      host: "0.0.0.0",
      port: 0,
      authToken: "synthetic-public-bind-token",
    }),
    /non-loopback bind requires explicit public-bind configuration/,
  );
});

test("loopback service authenticates state and CSRF-protects explicit onboarding and controls", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-server-"));
  await initHome(root);
  const store = new Store(path.join(root, "jobscan.db"));
  store.upsertJob(syntheticJob);
  const evaluation = store.recordEvaluation({
    job: syntheticJob,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-stage8",
    jobContentHash: "a".repeat(64),
    decision: "eligible",
    reasons: [{ code: "TITLE_INCLUDED", message: "Synthetic title matched" }],
  });
  store.queueEvaluation(evaluation.id);
  store.close();

  const logs: string[] = [];
  const service = await startLocalServer(root, {
    port: 0,
    authToken: "synthetic-auth-token",
    log: (event) => logs.push(JSON.stringify(event)),
    diagnostics: async () => ({
      model: { ready: false, detail: "synthetic model unavailable" },
      browser: { ready: false, detail: "synthetic browser unavailable" },
      sources: { ready: false, detail: "no synthetic source connected" },
    }),
  });
  try {
    assert.equal(service.host, "127.0.0.1");
    const origin = `http://${service.host}:${service.port}`;
    const script = await fetch(`${origin}/app.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /api\/session/);
    const health = await json(await fetch(`${origin}/health`));
    assert.equal(health.web.ready, true);
    assert.equal(health.dependencies.model.ready, false);
    assert.equal(health.dependencies.browser.ready, false);
    assert.equal(health.dependencies.sources.ready, false);

    assert.equal((await fetch(`${origin}/api/state`)).status, 401);
    const headers = { authorization: "Bearer synthetic-auth-token" };
    const session = await json(
      await fetch(`${origin}/api/session`, { headers }),
    );
    assert.ok(session.csrfToken);

    const state = await json(await fetch(`${origin}/api/state`, { headers }));
    assert.equal(state.settings.application.enabled, false);
    assert.equal(state.queue[0].status, "queued");
    assert.equal(state.scanResults[0].reasons[0].code, "TITLE_INCLUDED");
    assert.deepEqual(state.attempts, []);
    assert.deepEqual(state.receipts, []);
    assert.ok(Array.isArray(state.profiles));
    assert.ok(state.controls.backup.scopes.includes("database"));
    assert.ok(state.controls.deletion.scopes.includes("generated-artifacts"));

    const body = JSON.stringify({
      slug: "platform",
      targetRole: "Platform Director",
    });
    assert.equal(
      (
        await fetch(`${origin}/api/profiles`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        })
      ).status,
      401,
    );
    assert.equal(
      (await json(await fetch(`${origin}/api/state`, { headers }))).profiles
        .length,
      0,
    );
    assert.equal(
      (
        await fetch(`${origin}/api/profiles`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body,
        })
      ).status,
      403,
    );
    assert.equal(
      (await json(await fetch(`${origin}/api/state`, { headers }))).profiles
        .length,
      0,
    );
    const mutationHeaders = {
      ...headers,
      "content-type": "application/json",
      "x-csrf-token": session.csrfToken as string,
    };
    assert.equal(
      (
        await fetch(`${origin}/api/profiles`, {
          method: "POST",
          headers: mutationHeaders,
          body,
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await fetch(`${origin}/api/profiles/platform/facts`, {
          method: "POST",
          headers: mutationHeaders,
          body: JSON.stringify({
            id: "identity-name",
            field: "identity.name",
            value: "Sensitive Synthetic Name",
            provenance: "owner:web",
          }),
        })
      ).status,
      201,
    );

    const enableWithoutConfirmation = await fetch(
      `${origin}/api/settings/application`,
      {
        method: "PUT",
        headers: mutationHeaders,
        body: JSON.stringify({ enabled: true }),
      },
    );
    assert.equal(enableWithoutConfirmation.status, 400);
    assert.equal((await loadConfig(root)).application.enabled, false);
    assert.equal(
      (
        await fetch(`${origin}/api/settings/application`, {
          method: "PUT",
          headers: mutationHeaders,
          body: JSON.stringify({
            enabled: true,
            confirmation: "ENABLE APPLICATIONS",
          }),
        })
      ).status,
      200,
    );
    assert.equal((await loadConfig(root)).application.enabled, true);
    assert.equal(
      (
        await fetch(`${origin}/api/settings/quotas`, {
          method: "PUT",
          headers: mutationHeaders,
          body: JSON.stringify({ daily: 3, concurrent: 2 }),
        })
      ).status,
      200,
    );
    assert.equal((await loadConfig(root)).application.maxApplicationsPerDay, 3);
    assert.equal((await loadConfig(root)).application.maxConcurrent, 2);
    assert.equal((await loadConfig(root)).maxApplicationsPerDay, 3);

    const backup = await json(
      await fetch(`${origin}/api/control/backup`, {
        method: "POST",
        headers: mutationHeaders,
        body: JSON.stringify({ scope: "database" }),
      }),
    );
    assert.equal(backup.scope, "database");
    assert.equal((await stat(backup.path as string)).mode & 0o777, 0o600);

    for (const relative of [
      "resumes/profile/master/1/resume.md",
      "applications/job/attempt/audit.json",
      "browser/sessions/session.json",
    ]) {
      const artifact = path.join(root, relative);
      await mkdir(path.dirname(artifact), { recursive: true });
      await writeFile(artifact, "synthetic private artifact");
    }
    const deletion = await json(
      await fetch(`${origin}/api/control/delete`, {
        method: "POST",
        headers: mutationHeaders,
        body: JSON.stringify({
          scope: "generated-artifacts",
          confirmation: "DELETE",
        }),
      }),
    );
    assert.equal(deletion.deleted, "generated-artifacts");
    for (const relative of ["resumes", "applications", "browser/sessions"]) {
      await assert.rejects(access(path.join(root, relative)));
    }

    const ui = await fetch(`${origin}/`, { headers });
    assert.equal(ui.status, 200);
    const html = await ui.text();
    for (const label of [
      "Setup &amp; readiness",
      "Profile onboarding",
      "Resume provenance preview",
      "Scan reasons",
      "Queue, attempts, blockers &amp; receipts",
      "Settings &amp; controls",
    ])
      assert.match(html, new RegExp(label));
    assert.match(html, /id="fact"/);
    assert.match(html, /name="profileSlug"/);
    assert.match(html, /id="delete"/);

    const appScript = await (await fetch(`${origin}/app.js`)).text();
    assert.match(appScript, /api\/profiles\/.*\/facts/);
    assert.match(appScript, /api\/settings\/quotas/);
    assert.match(appScript, /api\/control\/delete/);

    const combinedLogs = logs.join("\n");
    assert.doesNotMatch(
      combinedLogs,
      /Sensitive Synthetic Name|synthetic-auth-token|ENABLE APPLICATIONS/,
    );
    assert.match(combinedLogs, /api\/profiles/);
  } finally {
    await service.close();
  }
});
