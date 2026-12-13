import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
  chmod,
} from "node:fs/promises";
import * as path from "node:path";
import * as YAML from "yaml";
import { z } from "zod";
import { configSchema, loadConfig } from "../config.js";
import { backupDatabase, doctor } from "../ops.js";
import { ProfileStore } from "../onboarding/profiles.js";
import { Store } from "../store.js";
import { APP_JS, UI } from "./ui.js";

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
const stagedFactDecisionSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("accept") }),
  z.object({ decision: z.literal("reject") }),
  z.object({
    decision: z.literal("edit"),
    value: z.union([
      z.string().min(1),
      z.boolean(),
      z.number(),
      z.array(z.string()),
    ]),
  }),
]);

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
    "content-security-policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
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
  return Promise.all([loadConfig(root), doctor(root)]).then(
    async ([config, setup]) => {
      const store = new Store(path.join(root, "jobscan.db"));
      const profiles = new ProfileStore(root);
      try {
        const scanResults = store.listEvaluations();
        const queue = store.listApplications();
        const attempts = store.listAttempts();
        const receipts = store
          .raw()
          .prepare(
            "SELECT attempt_id AS attemptId,application_id AS applicationId,receipt_hash AS receiptHash,receipt_json AS receipt,created_at AS createdAt FROM application_receipts ORDER BY id",
          )
          .all()
          .map((row: any) => ({ ...row, receipt: JSON.parse(row.receipt) }));
        const blockers = queue.filter((item) =>
          /blocked|failed|human|uncertain/.test(item.status),
        );
        const allProfiles = profiles.list() as Array<{ slug: string }>;
        const stagedImports = allProfiles.flatMap((item) =>
          profiles.listImports(item.slug).map((imported) => ({
            profileSlug: item.slug,
            ...profiles.showImport(item.slug, imported.id),
          })),
        );
        return {
          setup,
          profiles: allProfiles.map((item) => profiles.show(item.slug)),
          stagedImports,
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
    },
  );
}

export async function startLocalServer(
  root: string,
  options: ServerOptions = {},
) {
  const host = options.host ?? "127.0.0.1";
  if (
    host !== "127.0.0.1" &&
    host !== "::1" &&
    host !== "localhost" &&
    !options.allowPublicBind
  )
    throw new Error(
      "non-loopback bind requires explicit public-bind configuration",
    );
  const authToken = options.authToken ?? randomBytes(32).toString("base64url");
  if (!authToken) throw new Error("authentication token is required");
  const csrfToken = randomBytes(32).toString("base64url");
  let dependencies: Diagnostics = {
    model: { ready: false, detail: "diagnostic pending" },
    browser: { ready: false, detail: "diagnostic pending" },
    sources: { ready: false, detail: "diagnostic pending" },
  };
  const diagnostics =
    options.diagnostics ??
    (async () => {
      const config = await loadConfig(root);
      return {
        model: {
          ready: config.ai.provider !== "unconfigured",
          detail: config.ai.provider,
        },
        browser: {
          ready: config.browser.backend !== "unconfigured",
          detail: config.browser.backend,
        },
        sources: {
          ready: config.sources.some((source) => source.enabled),
          detail: `${config.sources.filter((source) => source.enabled).length} enabled`,
        },
      };
    });
  void diagnostics()
    .then((value) => {
      dependencies = value;
    })
    .catch((error: unknown) => {
      const detail =
        error instanceof Error ? error.message : "diagnostic failed";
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
      if (method === "GET" && url.pathname === "/favicon.ico") {
        status = 204;
        response.writeHead(status, { "cache-control": "no-store" });
        response.end();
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
      if (
        !["GET", "HEAD", "OPTIONS"].includes(method) &&
        !safeEqual(
          request.headers["x-csrf-token"] as string | undefined,
          csrfToken,
        )
      ) {
        status = 403;
        send(response, status, { error: "valid CSRF token required" });
        return;
      }
      if (method === "POST" && url.pathname === "/api/profiles") {
        const input = profileSchema.parse(await body(request));
        const profiles = new ProfileStore(root);
        try {
          send(
            response,
            (status = 201),
            profiles.create(input.slug, input.targetRole),
          );
        } finally {
          profiles.close();
        }
        return;
      }
      const factMatch = url.pathname.match(/^\/api\/profiles\/([^/]+)\/facts$/);
      if (method === "POST" && factMatch) {
        const input = factSchema.parse(await body(request));
        const profiles = new ProfileStore(root);
        try {
          send(
            response,
            (status = 201),
            profiles.addFact(decodeURIComponent(factMatch[1]!), {
              ...input,
              authority: "verified",
              ownership: { profile: decodeURIComponent(factMatch[1]!) },
            }),
          );
        } finally {
          profiles.close();
        }
        return;
      }
      const stagedFactMatch = url.pathname.match(
        /^\/api\/profiles\/([^/]+)\/imports\/([^/]+)\/facts\/([^/]+)$/,
      );
      if (method === "PUT" && stagedFactMatch) {
        const [profileSlug, importId, factId] = stagedFactMatch
          .slice(1)
          .map((part) => decodeURIComponent(part!));
        const input = stagedFactDecisionSchema.parse(await body(request));
        const profiles = new ProfileStore(root);
        try {
          if (input.decision === "reject") {
            send(
              response,
              (status = 200),
              profiles.rejectImport(
                profileSlug!,
                importId!,
                [factId!],
                "owner:web",
              ),
            );
          } else {
            const result = profiles.acceptImport(
              profileSlug!,
              importId!,
              [factId!],
              "owner:web",
            );
            if (input.decision === "edit")
              profiles.amendFact(profileSlug!, factId!, input.value);
            send(response, (status = 200), result);
          }
        } finally {
          profiles.close();
        }
        return;
      }
      if (method === "PUT" && url.pathname === "/api/settings/application") {
        const input = z
          .object({ enabled: z.boolean(), confirmation: z.string().optional() })
          .parse(await body(request));
        if (input.enabled && input.confirmation !== "ENABLE APPLICATIONS") {
          status = 400;
          send(response, status, {
            error: "explicit enablement confirmation required",
          });
          return;
        }
        await writeConfig(root, (value) => {
          value.application.enabled = input.enabled;
        });
        send(response, (status = 200), { enabled: input.enabled });
        return;
      }
      if (method === "PUT" && url.pathname === "/api/settings/quotas") {
        const input = z
          .object({
            daily: z.number().int().nonnegative(),
            concurrent: z.number().int().positive(),
          })
          .parse(await body(request));
        await writeConfig(root, (value) => {
          value.maxApplicationsPerDay = input.daily;
          value.application.maxApplicationsPerDay = input.daily;
          value.application.maxConcurrent = input.concurrent;
        });
        send(response, (status = 200), input);
        return;
      }
      if (method === "POST" && url.pathname === "/api/control/backup") {
        const input = z
          .object({ scope: z.literal("database") })
          .parse(await body(request));
        const directory = path.join(root, "backups");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const destination = path.join(directory, `jobscan-${Date.now()}.db`);
        await backupDatabase(path.join(root, "jobscan.db"), destination);
        send(response, (status = 200), {
          scope: input.scope,
          path: destination,
        });
        return;
      }
      if (method === "POST" && url.pathname === "/api/control/delete") {
        const input = z
          .object({
            scope: z.enum(["generated-artifacts", "backups"]),
            confirmation: z.literal("DELETE"),
          })
          .parse(await body(request));
        const targets =
          input.scope === "backups"
            ? [path.join(root, "backups")]
            : [
                path.join(root, "resumes"),
                path.join(root, "applications"),
                path.join(root, "browser", "sessions"),
              ];
        await Promise.all(
          targets.map((target) => rm(target, { recursive: true, force: true })),
        );
        send(response, (status = 200), { deleted: input.scope });
        return;
      }
      status = 404;
      send(response, status, { error: "not found" });
    } catch (error) {
      status =
        error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500;
      send(response, status, {
        error: error instanceof Error ? error.message : "request failed",
      });
    } finally {
      options.log?.({ method, path: url.pathname, status });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 3210, host, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("server address unavailable");
  return {
    host,
    port: address.port,
    authToken,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
