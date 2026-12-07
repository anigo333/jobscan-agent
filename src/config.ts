import { mkdir, writeFile, chmod, access, readFile } from "node:fs/promises";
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
export const configSchema = z.object({
  version: z.literal(1),
  maxApplicationsPerDay: z.number().int().nonnegative().default(5),
  sources: z
    .array(
      z.object({
        provider: z.string(),
        key: z.string(),
        options: z.record(z.string(), z.unknown()).default({}),
        enabled: z.boolean().default(true),
      }),
    )
    .default([]),
  criteria: criteriaSchema,
  application: z.object({
    enabled: z.boolean().default(false),
    autoSubmit: z.boolean().default(false),
    resumeSource: z.string(),
    candidateProfile: z.string(),
    hermesCommand: z.string().default("hermes"),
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
  version: 1,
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
    autoSubmit: false,
    resumeSource: "./resume.md",
    candidateProfile: "./candidate.yaml",
    hermesCommand: "hermes",
  },
};
const neutralCandidate = {
  version: 1,
  identity: { name: "Example Candidate", email: "candidate@example.com" },
  workAuthorization: { countries: ["US"], requiresSponsorship: false },
  locations: { countries: ["US"], remote: true, relocation: false },
  approvedAnswers: {},
};
export async function initHome(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const files: Array<[string, string]> = [
    ["config.yaml", YAML.stringify(neutralConfig)],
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
export async function loadConfig(root: string) {
  return configSchema.parse(
    YAML.parse(await readFile(path.join(root, "config.yaml"), "utf8")),
  );
}
export async function loadCandidate(root: string, file?: string) {
  const p = file ?? path.join(root, "candidate.yaml");
  return candidateSchema.parse(
    YAML.parse(await readFile(path.resolve(root, p), "utf8")),
  );
}
