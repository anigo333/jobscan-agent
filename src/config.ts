import {
  mkdir,
  writeFile,
  chmod,
  access,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import * as path from "node:path";
import * as YAML from "yaml";
import { z } from "zod";

export const criteriaSchema = z.object({
  includeTitles: z.array(z.string()).default([]),
  excludeTitles: z.array(z.string()).default([]),
  countries: z.array(z.string()).default([]),
  remote: z.boolean().default(true),
  relocation: z.boolean().default(false),
  minimumBase: z.number().optional(),
  currency: z.string().default("USD"),
  postedWithinDays: z.number().int().positive().default(30),
  excludedCompanies: z.array(z.string()).default([]),
  requiredKeywords: z.array(z.string()).default([]),
  excludedKeywords: z.array(z.string()).default([]),
  requireWorkAuthorizationMatch: z.boolean().default(true),
});
const sourceSchema = z.object({
  provider: z.string(),
  key: z.string(),
  options: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean().default(true),
});
const v1ConfigSchema = z.object({
  version: z.literal(1),
  maxApplicationsPerDay: z.number().int().nonnegative().default(5),
  sources: z.array(sourceSchema).default([]),
  criteria: criteriaSchema,
  application: z.object({
    enabled: z.boolean().default(false),
    autoSubmit: z.boolean().default(false),
    resumeSource: z.string(),
    candidateProfile: z.string(),
    hermesCommand: z.string().default("hermes"),
  }),
});
export const configSchema = z.object({
  version: z.literal(2),
  activeProfile: z.string().optional(),
  ai: z.object({
    provider: z.string().default("unconfigured"),
    model: z.string().default(""),
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
  }),
  browser: z.object({
    backend: z.string().default("unconfigured"),
    headless: z.boolean().default(true),
  }),
  maxApplicationsPerDay: z.number().int().nonnegative().default(5),
  sources: z.array(sourceSchema).default([]),
  criteria: criteriaSchema,
  application: z.object({
    enabled: z.boolean().default(false),
    mode: z.literal("autonomous").default("autonomous"),
    maxApplicationsPerDay: z.number().int().nonnegative().default(5),
    maxConcurrent: z.number().int().positive().default(1),
    allowedAdapters: z.array(z.string()).default(["greenhouse"]),
    receiptRequired: z.literal(true).default(true),
    captcha: z.object({
      mode: z.literal("autonomous").default("autonomous"),
      maxAttempts: z.number().int().nonnegative().default(3),
      onFailure: z.literal("automation_blocked").default("automation_blocked"),
    }),
    unknownRequiredAnswer: z.object({
      action: z.literal("blocked_missing_fact").default("blocked_missing_fact"),
    }),
    authentication: z.object({
      action: z.literal("automation_blocked").default("automation_blocked"),
    }),
    legalControl: z.object({
      action: z.literal("blocked_missing_fact").default("blocked_missing_fact"),
    }),
    resumeSource: z.string().default("./resume.md"),
    candidateProfile: z.string().default("./candidate.yaml"),
  }),
  integrations: z.object({
    hermes: z.object({ enabled: z.boolean().default(false) }),
  }),
});
export const candidateSchema = z.object({
  version: z.literal(1),
  identity: z.object({ name: z.string().min(1), email: z.string().email() }),
  workAuthorization: z.object({
    countries: z.array(z.string()),
    requiresSponsorship: z.boolean(),
  }),
  locations: z.object({
    countries: z.array(z.string()),
    remote: z.boolean(),
    relocation: z.boolean(),
  }),
  approvedAnswers: z
    .record(z.string(), z.union([z.string(), z.boolean(), z.number()]))
    .default({}),
});
export type Config = z.infer<typeof configSchema>;
export type Criteria = z.infer<typeof criteriaSchema>;
export type Candidate = z.infer<typeof candidateSchema>;
const neutralConfig = {
  version: 2,
  ai: { provider: "unconfigured", model: "" },
  browser: { backend: "camofox", headless: true },
  maxApplicationsPerDay: 5,
  sources: [],
  criteria: {
    includeTitles: ["Engineering"],
    excludeTitles: [],
    countries: ["US"],
    remote: true,
    relocation: false,
    currency: "USD",
    postedWithinDays: 30,
    excludedCompanies: [],
    requiredKeywords: [],
    excludedKeywords: [],
    requireWorkAuthorizationMatch: true,
  },
  application: {
    enabled: false,
    mode: "autonomous",
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    allowedAdapters: ["greenhouse"],
    receiptRequired: true,
    captcha: {
      mode: "autonomous",
      maxAttempts: 3,
      onFailure: "automation_blocked",
    },
    unknownRequiredAnswer: { action: "blocked_missing_fact" },
    authentication: { action: "automation_blocked" },
    legalControl: { action: "blocked_missing_fact" },
    resumeSource: "./resume.md",
    candidateProfile: "./candidate.yaml",
  },
  integrations: { hermes: { enabled: false } },
};
const neutralCandidate = {
  version: 1,
  identity: { name: "Example Candidate", email: "candidate@example.com" },
  workAuthorization: { countries: ["US"], requiresSponsorship: false },
  locations: { countries: ["US"], remote: true, relocation: false },
  approvedAnswers: {},
};
export async function initHome(
  root: string,
  options: Readonly<{ browserBackend?: "camofox" | "playwright" }> = {},
) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const initialConfig = {
    ...neutralConfig,
    browser: {
      ...neutralConfig.browser,
      backend: options.browserBackend ?? neutralConfig.browser.backend,
    },
  };
  const files: Array<[string, string]> = [
    ["config.yaml", YAML.stringify(initialConfig)],
    ["candidate.yaml", YAML.stringify(neutralCandidate)],
    [
      "resume.md",
      "# Example Candidate\n\nReplace this file with a truthful master resume.\n",
    ],
  ];
  for (const [name, value] of files) {
    const p = path.join(root, name);
    try {
      await access(p);
    } catch {
      await writeFile(p, value as string, { mode: 0o600 });
    }
    await chmod(p, 0o600);
  }
  await mkdir(path.join(root, "applications"), {
    recursive: true,
    mode: 0o700,
  });
}
export function migrateV1Config(input: unknown): Config {
  const old = v1ConfigSchema.parse(input);
  return configSchema.parse({
    ...neutralConfig,
    maxApplicationsPerDay: old.maxApplicationsPerDay,
    sources: old.sources,
    criteria: old.criteria,
    application: {
      ...neutralConfig.application,
      enabled: old.application.enabled,
      maxApplicationsPerDay: old.maxApplicationsPerDay,
      resumeSource: old.application.resumeSource,
      candidateProfile: old.application.candidateProfile,
    },
  });
}
export async function loadConfig(root: string, options = { migrate: true }) {
  const configPath = path.join(root, "config.yaml");
  const parsed: unknown = YAML.parse(await readFile(configPath, "utf8"));
  if ((parsed as { version?: unknown })?.version !== 1)
    return configSchema.parse(parsed);
  const migrated = migrateV1Config(parsed);
  if (options.migrate) {
    const temp = `${configPath}.migrate-${process.pid}`;
    try {
      await writeFile(temp, YAML.stringify(migrated), { mode: 0o600 });
      configSchema.parse(YAML.parse(await readFile(temp, "utf8")));
      await rename(temp, configPath);
      await chmod(configPath, 0o600);
    } finally {
      await rm(temp, { force: true });
    }
  }
  return migrated;
}
export async function loadCandidate(root: string, file?: string) {
  const p = file ?? path.join(root, "candidate.yaml");
  return candidateSchema.parse(
    YAML.parse(await readFile(path.resolve(root, p), "utf8")),
  );
}

export async function writePrivateYaml(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temporary, YAML.stringify(value), { mode: 0o600 });
    await rename(temporary, file);
    await chmod(file, 0o600);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writeConfig(root: string, value: unknown) {
  const parsed = configSchema.parse(value);
  await writePrivateYaml(path.join(root, "config.yaml"), parsed);
  return parsed;
}
