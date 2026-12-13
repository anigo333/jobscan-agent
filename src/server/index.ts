import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile, chmod } from "node:fs/promises";
import * as path from "node:path";
import * as YAML from "yaml";
import { z } from "zod";
import { configSchema, loadConfig } from "../config.js";
import { backupDatabase, doctor } from "../ops.js";
import { ProfileStore } from "../onboarding/profiles.js";
import { Store } from "../store.js";

type Dependency = { ready: boolean; detail: string };
type Diagnostics = {
  model: Dependency;
  browser: Dependency;
  sources: Dependency;
};
type LogEvent = { method: string; path: string; status: number };
type ServerOptions = {
  host?: string;
  port?: number;
  authToken?: string;
  allowPublicBind?: boolean;
  log?: (event: LogEvent) => void;
  diagnostics?: () => Promise<Diagnostics>;
};

const profileSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  targetRole: z.string().trim().min(1),
});
const factSchema = z.object({
  id: z.string().min(1),
  field: z.string().min(1),
  value: z.union([z.string(), z.boolean(), z.number(), z.array(z.string())]),
  provenance: z.string().min(1).default("owner:web"),
});

function safeEqual(actual: string | undefined, expected: string) {
  if (!actual) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function send(response: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  });
  response.end(body);
}

function page(response: ServerResponse) {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'",
  });
  response.end(UI);
}

async function body(request: IncomingMessage) {
  let text = "";
  for await (const chunk of request) {
    text += String(chunk);
    if (text.length > 64 * 1024) throw new Error("request body is too large");
  }
  return text ? (JSON.parse(text) as unknown) : {};
}

async function writeConfig(root: string, mutate: (value: any) => void) {
  const file = path.join(root, "config.yaml");
  const value = YAML.parse(await readFile(file, "utf8"));
  mutate(value);
  configSchema.parse(value);
  const temporary = `${file}.web-${process.pid}`;
  await writeFile(temporary, YAML.stringify(value), { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
  await chmod(file, 0o600);
}

function readState(root: string) {
  return Promise.all([loadConfig(root), doctor(root)]).then(async ([config, setup]) => {
    const store = new Store(path.join(root, "jobscan.db"));
    const profiles = new ProfileStore(root);
    try {
      const scanResults = store.listEvaluations();
      const queue = store.listApplications();
      const attempts = store.listAttempts();
      const receipts = store.raw().prepare(
        "SELECT attempt_id AS attemptId,application_id AS applicationId,receipt_hash AS receiptHash,receipt_json AS receipt,created_at AS createdAt FROM application_receipts ORDER BY id",
      ).all().map((row: any) => ({ ...row, receipt: JSON.parse(row.receipt) }));
      const blockers = queue.filter((item) => /blocked|failed|human|uncertain/.test(item.status));
      const allProfiles = profiles.list() as Array<{ slug: string }>;
      return {
        setup,
        profiles: allProfiles.map((item) => profiles.show(item.slug)),
        resumePreview: allProfiles.map((item) => {
          const profile = profiles.show(item.slug);
          return {
            profile: item.slug,
            claims: profile.facts.map((fact) => ({
              field: fact.field,
              value: fact.value,
              provenance: fact.provenance,
              evidenceId: fact.id,
            })),
          };
        }),
        scanResults,
        queue,
        attempts,
        blockers,
        receipts,
        settings: {
          application: {
            enabled: config.application.enabled,
            mode: config.application.mode,
          },
          quotas: {
            daily: config.application.maxApplicationsPerDay,
            concurrent: config.application.maxConcurrent,
          },
        },
        controls: {
          backup: { scopes: ["database"] },
          deletion: { scopes: ["generated-artifacts", "backups"] },
        },
      };
    } finally {
      profiles.close();
      store.close();
    }
  });
}

export async function startLocalServer(root: string, options: ServerOptions = {}) {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost" && !options.allowPublicBind)
    throw new Error("non-loopback bind requires explicit public-bind configuration");
  const authToken = options.authToken ?? randomBytes(32).toString("base64url");
  if (!authToken) throw new Error("authentication token is required");
  const csrfToken = randomBytes(32).toString("base64url");
  let dependencies: Diagnostics = {
    model: { ready: false, detail: "diagnostic pending" },
    browser: { ready: false, detail: "diagnostic pending" },
    sources: { ready: false, detail: "diagnostic pending" },
  };
  const diagnostics = options.diagnostics ?? (async () => {
    const config = await loadConfig(root);
    return {
      model: { ready: config.ai.provider !== "unconfigured", detail: config.ai.provider },
      browser: { ready: config.browser.backend !== "unconfigured", detail: config.browser.backend },
      sources: { ready: config.sources.some((source) => source.enabled), detail: `${config.sources.filter((source) => source.enabled).length} enabled` },
    };
  });
  void diagnostics().then((value) => { dependencies = value; }).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : "diagnostic failed";
    dependencies = {
      model: { ready: false, detail },
      browser: { ready: false, detail },
      sources: { ready: false, detail },
    };
  });

  const server = createServer(async (request, response) => {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", `http://${host}`);
    let status = 500;
    try {
      if (method === "GET" && url.pathname === "/health") {
        status = 200;
        send(response, status, { web: { ready: true }, dependencies });
        return;
      }
      if (method === "GET" && url.pathname === "/app.js") {
        status = 200;
        response.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(APP_JS);
        return;
      }
      const queryToken = url.searchParams.get("token") ?? undefined;
      const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, "");
      if (!safeEqual(bearer ?? queryToken, authToken)) {
        status = 401;
        send(response, status, { error: "authentication required" });
        return;
      }
      if (method === "GET" && url.pathname === "/") {
        status = 200;
        page(response);
        return;
      }
      if (method === "GET" && url.pathname === "/api/session") {
        status = 200;
        send(response, status, { csrfToken });
        return;
      }
      if (method === "GET" && url.pathname === "/api/state") {
        status = 200;
        send(response, status, await readState(root));
        return;
      }
      if (!["GET", "HEAD", "OPTIONS"].includes(method) && !safeEqual(request.headers["x-csrf-token"] as string | undefined, csrfToken)) {
        status = 403;
        send(response, status, { error: "valid CSRF token required" });
        return;
      }
      if (method === "POST" && url.pathname === "/api/profiles") {
        const input = profileSchema.parse(await body(request));
        const profiles = new ProfileStore(root);
        try { send(response, status = 201, profiles.create(input.slug, input.targetRole)); }
        finally { profiles.close(); }
        return;
      }
      const factMatch = url.pathname.match(/^\/api\/profiles\/([^/]+)\/facts$/);
      if (method === "POST" && factMatch) {
        const input = factSchema.parse(await body(request));
        const profiles = new ProfileStore(root);
        try {
          send(response, status = 201, profiles.addFact(decodeURIComponent(factMatch[1]!), {
            ...input,
            authority: "verified",
            ownership: { profile: decodeURIComponent(factMatch[1]!) },
          }));
        } finally { profiles.close(); }
        return;
      }
      if (method === "PUT" && url.pathname === "/api/settings/application") {
        const input = z.object({ enabled: z.boolean(), confirmation: z.string().optional() }).parse(await body(request));
        if (input.enabled && input.confirmation !== "ENABLE APPLICATIONS") {
          status = 400;
          send(response, status, { error: "explicit enablement confirmation required" });
          return;
        }
        await writeConfig(root, (value) => { value.application.enabled = input.enabled; });
        send(response, status = 200, { enabled: input.enabled });
        return;
      }
      if (method === "POST" && url.pathname === "/api/control/backup") {
        const input = z.object({ scope: z.literal("database") }).parse(await body(request));
        const directory = path.join(root, "backups");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const destination = path.join(directory, `jobscan-${Date.now()}.db`);
        await backupDatabase(path.join(root, "jobscan.db"), destination);
        send(response, status = 200, { scope: input.scope, path: destination });
        return;
      }
      if (method === "POST" && url.pathname === "/api/control/delete") {
        const input = z.object({ scope: z.enum(["generated-artifacts", "backups"]), confirmation: z.literal("DELETE") }).parse(await body(request));
        const target = input.scope === "backups" ? path.join(root, "backups") : path.join(root, "artifacts");
        await rm(target, { recursive: true, force: true });
        send(response, status = 200, { deleted: input.scope });
        return;
      }
      status = 404;
      send(response, status, { error: "not found" });
    } catch (error) {
      status = error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500;
      send(response, status, { error: error instanceof Error ? error.message : "request failed" });
    } finally {
      options.log?.({ method, path: url.pathname, status });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 3210, host, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  return {
    host,
    port: address.port,
    authToken,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

const UI = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Jobscan local control plane</title><style>body{font:16px system-ui;max-width:70rem;margin:auto;padding:1rem;background:#f7f8fa;color:#17202a}section{background:white;border:1px solid #dfe4ea;border-radius:.5rem;padding:1rem;margin:1rem 0}button,input,select{min-height:44px;margin:.25rem;padding:.5rem}pre{white-space:pre-wrap;overflow-wrap:anywhere}.error{color:#a00}</style></head><body><h1>Jobscan local control plane</h1><p id="status">Loading authenticated local state…</p><section><h2>Setup & readiness</h2><pre id="setup"></pre></section><section><h2>Profile onboarding</h2><form id="profile"><input name="slug" placeholder="profile-slug" required><input name="targetRole" placeholder="Target role" required><button>Create profile</button></form><form id="fact"><input name="profileSlug" placeholder="profile-slug" required><input name="id" placeholder="fact-id" required><input name="field" placeholder="field (for example identity.name)" required><input name="value" placeholder="value" required><input name="provenance" value="owner:web" required><button>Add verified fact</button></form><pre id="profiles"></pre></section><section><h2>Resume provenance</h2><pre id="resume"></pre></section><section><h2>Scan reasons</h2><pre id="scans"></pre></section><section><h2>Queue, attempts & receipts</h2><pre id="applications"></pre></section><section><h2>Settings & controls</h2><button id="enable">Enable applications explicitly</button><button id="backup">Create database backup</button><form id="delete"><select name="scope"><option value="generated-artifacts">Generated artifacts</option><option value="backups">Backups</option></select><input name="confirmation" placeholder="Type DELETE to confirm" required><button>Delete selected scope</button></form><pre id="settings"></pre></section><script src="/app.js"></script></body></html>`;

const APP_JS = `const el=id=>document.getElementById(id),q=new URLSearchParams(location.search),token=q.get('token')||sessionStorage.getItem('jobscan-token');if(q.get('token')){sessionStorage.setItem('jobscan-token',q.get('token'));history.replaceState({},'',location.pathname)}const headers={authorization:'Bearer '+token};let csrf;const mutationHeaders=()=>({'content-type':'application/json','x-csrf-token':csrf});async function api(url,options={}){const r=await fetch(url,{...options,headers:{...headers,...options.headers}});if(!r.ok)throw new Error((await r.json()).error);return r.json()}async function refresh(){csrf=(await api('/api/session')).csrfToken;const s=await api('/api/state');el('status').textContent='Authenticated; applications '+(s.settings.application.enabled?'enabled':'disabled');el('setup').textContent=JSON.stringify(s.setup,null,2);el('profiles').textContent=JSON.stringify(s.profiles,null,2);el('resume').textContent=JSON.stringify(s.resumePreview,null,2);el('scans').textContent=JSON.stringify(s.scanResults,null,2);el('applications').textContent=JSON.stringify({queue:s.queue,attempts:s.attempts,blockers:s.blockers,receipts:s.receipts},null,2);el('settings').textContent=JSON.stringify({settings:s.settings,controls:s.controls},null,2)}el('profile').addEventListener('submit',async e=>{e.preventDefault();const f=new FormData(el('profile'));await api('/api/profiles',{method:'POST',headers:mutationHeaders(),body:JSON.stringify({slug:f.get('slug'),targetRole:f.get('targetRole')})});el('profile').reset();await refresh()});el('fact').addEventListener('submit',async e=>{e.preventDefault();const f=new FormData(el('fact')),slug=encodeURIComponent(String(f.get('profileSlug')));await api('/api/profiles/'+slug+'/facts',{method:'POST',headers:mutationHeaders(),body:JSON.stringify({id:f.get('id'),field:f.get('field'),value:f.get('value'),provenance:f.get('provenance')})});el('fact').reset();await refresh()});el('enable').onclick=async()=>{if(confirm('Enable autonomous applications allowed by policy?')){await api('/api/settings/application',{method:'PUT',headers:mutationHeaders(),body:JSON.stringify({enabled:true,confirmation:'ENABLE APPLICATIONS'})});await refresh()}};el('backup').onclick=async()=>{await api('/api/control/backup',{method:'POST',headers:mutationHeaders(),body:JSON.stringify({scope:'database'})});await refresh()};el('delete').addEventListener('submit',async e=>{e.preventDefault();const f=new FormData(el('delete'));await api('/api/control/delete',{method:'POST',headers:mutationHeaders(),body:JSON.stringify({scope:f.get('scope'),confirmation:f.get('confirmation')})});el('delete').reset();await refresh()});refresh().catch(e=>{el('status').textContent=e.message;el('status').className='error'})`;