import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { initHome } from "../../src/config.js";
import { startLocalServer } from "../../src/server/index.js";
import { Store } from "../../src/store.js";

const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage8-browser-"));
await initHome(root);
const store = new Store(path.join(root, "jobscan.db"));
const job = {
  id: "fixture:greenhouse:stage8-browser",
  provider: "greenhouse",
  sourceKey: "fixture-board",
  title: "Synthetic Platform Director",
  company: "Example Test Company",
  canonicalUrl: "https://example.test/jobs/stage8-browser",
  requisition: "SYN-BROWSER-8",
  description: "Lead synthetic systems",
  locations: [{ country: "US", remote: true }],
};
store.upsertJob(job);
const evaluation = store.recordEvaluation({
  job,
  profileId: "synthetic-profile",
  profileVersion: 1,
  criteriaVersion: "criteria-stage8-browser",
  jobContentHash: "b".repeat(64),
  decision: "eligible",
  reasons: [{ code: "TITLE_INCLUDED", message: "Synthetic title matched" }],
});
store.queueEvaluation(evaluation.id);
store.close();

const service = await startLocalServer(root, {
  port: 0,
  authToken: "synthetic-browser-auth-token",
  diagnostics: async () => ({
    model: { ready: false, detail: "synthetic model unavailable" },
    browser: { ready: false, detail: "synthetic browser unavailable" },
    sources: { ready: false, detail: "no synthetic source connected" },
  }),
});
console.log(JSON.stringify({
  origin: `http://${service.host}:${service.port}`,
  token: service.authToken,
  root,
}));

const shutdown = () => void service.close().then(() => process.exit(0));
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
await new Promise(() => undefined);
