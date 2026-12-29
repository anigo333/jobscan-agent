import {
  access,
  chmod,
  copyFile,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import * as path from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { initHome, loadConfig, writeConfig } from "./config.js";
import { ProfileStore, type ProfileFact } from "./onboarding/profiles.js";
import { Store } from "./store.js";

type Answers = Readonly<{
  question(prompt: string): Promise<string>;
  secret(prompt: string): Promise<string>;
  close(): void;
}>;

function yes(value: string) {
  return /^(y|yes)$/i.test(value.trim());
}

async function required(
  io: Answers,
  prompt: string,
  validate: (value: string) => boolean = Boolean,
) {
  for (;;) {
    const value = (await io.question(prompt)).trim();
    if (/^(cancel|quit)$/i.test(value))
      throw new Error("Setup cancelled; no changes were written.");
    if (validate(value)) return value;
    stdout.write(
      "That value is not valid. Please try again, or type cancel.\n",
    );
  }
}

async function answers(supplied?: Answers): Promise<Answers> {
  if (supplied) return supplied;
  if (stdin.isTTY) {
    const io = createInterface({ input: stdin, output: stdout });
    return {
      question: (prompt: string) => io.question(prompt),
      async secret(prompt: string) {
        stdout.write(prompt);
        const readline = io as unknown as {
          _writeToOutput: (value: string) => void;
        };
        const previous = readline._writeToOutput;
        readline._writeToOutput = () => {};
        try {
          const value = await io.question("");
          stdout.write("\n");
          return value;
        } finally {
          readline._writeToOutput = previous;
        }
      },
      close: () => io.close(),
    };
  }
  let piped = "";
  for await (const chunk of stdin) piped += String(chunk);
  const lines = piped.split(/\r?\n/);
  return {
    async question(prompt: string) {
      stdout.write(prompt);
      return lines.shift() ?? "";
    },
    async secret(prompt: string) {
      stdout.write(prompt);
      return lines.shift() ?? "";
    },
    close() {},
  };
}

const providers = ["openai-compatible", "anthropic", "gemini"] as const;

async function collectModel(io: Answers) {
  const provider = await required(
    io,
    "Model provider (openai-compatible, anthropic, or gemini): ",
    (value) => providers.includes(value as (typeof providers)[number]),
  );
  const model = await required(io, "Model name: ");
  const baseUrl = await required(io, "HTTPS base URL: ", (value) => {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  });
  const apiKey = (await io.secret("API key (input hidden): ")).trim();
  if (!apiKey || /^(cancel|quit)$/i.test(apiKey))
    throw new Error("Setup cancelled; no changes were written.");
  return { provider, model, baseUrl, apiKey };
}

async function exists(file: string) {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return false;
    throw error;
  }
}

function fact(
  id: string,
  field: string,
  value: ProfileFact["value"],
): ProfileFact {
  return {
    id,
    field,
    value,
    authority: "verified",
    provenance: "owner:guided-profile-onboarding",
    ownership: { profile: "pending" },
  };
}

export async function runSetupWizard(
  home: string,
  supplied?: Answers,
  provisionDefaults?: () => Promise<unknown>,
) {
  const io = await answers(supplied);
  let createdHome = false;
  try {
    const existingHome = await exists(path.join(home, "config.yaml"));
    if (existingHome) {
      await loadConfig(home);
      stdout.write(
        "Existing Jobscan home found. Global setup is preserved; continuing with profile management only.\n",
      );
    } else {
      stdout.write(
        "Jobscan profile onboarding — setup defaults stay unchanged and applications remain disabled.\n",
      );
    }
    stdout.write(
      "Type cancel at any prompt to stop before profile changes are written.\n",
    );

    const existingProfiles = existingHome
      ? (() => {
          const profiles = new ProfileStore(home);
          try {
            return profiles.list() as Array<{ slug: string }>;
          } finally {
            profiles.close();
          }
        })()
      : [];
    if (existingProfiles.length)
      stdout.write(
        `Existing profiles: ${existingProfiles.map(({ slug }) => slug).join(", ")}\n`,
      );
    const slug = await required(
      io,
      "Profile id (new or existing, lowercase words and hyphens): ",
      (value) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(value),
    );
    const selected = existingProfiles.some((profile) => profile.slug === slug);

    if (selected) {
      if (
        !yes(
          await required(
            io,
            `Select existing profile ${slug}? [yes/no]: `,
            (value) => /^(yes|no|y|n)$/i.test(value),
          ),
        )
      )
        throw new Error("Setup cancelled; no changes were written.");
      const activate = yes(
        await required(io, "Activate this profile? [yes/no]: ", (value) =>
          /^(yes|no|y|n)$/i.test(value),
        ),
      );
      const config = await loadConfig(home);
      const profiles = new ProfileStore(home);
      try {
        if (activate) profiles.activate(slug);
      } finally {
        profiles.close();
      }
      await writeConfig(home, { ...config, activeProfile: slug });
      const sourceState = config.sources.length
        ? `${config.sources.length} existing source configuration(s) preserved; registry readiness varies by adapter`
        : "no source URLs configured, so scanning is not production-ready";
      stdout.write(
        `\nConfiguration preview\nActive profile: ${slug} (configured)\nAI: ${config.ai.provider} / ${config.ai.model}${config.ai.baseUrl ? ` at ${config.ai.baseUrl}` : ""} (configured); API key <configured, hidden>, stored via ${config.ai.apiKey}\nBrowser: ${config.browser.backend}, headless (existing/default)\nSources: exact source registry preserved; ${sourceState}\nCriteria: existing/default title, location, age, keyword, and authorization filters remain active\nApplications: ${config.application.enabled ? "enabled by existing configuration" : "disabled by default"}; daily quota ${config.application.maxApplicationsPerDay}, concurrency ${config.application.maxConcurrent}; adapter allowlist preserved\nSafety: receipts required; CAPTCHA retries fail closed to automation_blocked; unknown required answers, authentication, and legal controls fail closed\nIntegrations: Hermes remains optional and ${config.integrations.hermes.enabled ? "enabled by existing configuration" : "disabled by default"}\nStatus: profile and AI are configured; unchanged sections remain existing/default; source scanning and application adapters are not production-ready until their separate readiness gates pass.\n`,
      );
      stdout.write(
        `\nSelected profile ${slug}. Global setup remains unchanged.\n`,
      );
      printNextCommands(slug, home);
      return;
    }

    const targetRole = await required(io, "Primary target role: ");
    const name = await required(io, "Full name (owner verified): ");
    const email = await required(io, "Email (owner verified): ", (value) =>
      /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value),
    );
    const location = await required(io, "Current location: ");
    const workAuthorized = yes(
      await required(
        io,
        "Authorized to work in target locations? [yes/no]: ",
        (value) => /^(yes|no|y|n)$/i.test(value),
      ),
    );
    const sponsorship = yes(
      await required(io, "Require sponsorship? [yes/no]: ", (value) =>
        /^(yes|no|y|n)$/i.test(value),
      ),
    );
    const targetLocations = (
      await required(io, "Target locations (comma separated): ")
    )
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const remote = yes(
      await required(io, "Open to remote work? [yes/no]: ", (value) =>
        /^(yes|no|y|n)$/i.test(value),
      ),
    );
    const relocation = yes(
      await required(io, "Open to relocation? [yes/no]: ", (value) =>
        /^(yes|no|y|n)$/i.test(value),
      ),
    );
    const resumePath = path.resolve(
      await required(io, "Truthful resume file path: "),
    );
    const resume = await readFile(resumePath, "utf8");
    if (!resume.trim()) throw new Error("Resume file is empty");

    stdout.write(
      `\nReview profile ${slug}: ${targetRole}; ${name}; ${email}; ${targetLocations.join(", ")}.\n`,
    );
    if (
      !yes(
        await required(io, "Write this verified profile? [yes/no]: ", (value) =>
          /^(yes|no|y|n)$/i.test(value),
        ),
      )
    )
      throw new Error("Setup cancelled; no changes were written.");
    const activate = yes(
      await required(io, "Activate this profile? [yes/no]: ", (value) =>
        /^(yes|no|y|n)$/i.test(value),
      ),
    );

    const currentConfig = existingHome ? await loadConfig(home) : undefined;
    const preserveCredential =
      currentConfig?.ai.apiKey?.startsWith("file:") &&
      !yes(
        await required(
          io,
          "Replace existing model credential? [yes/no]: ",
          (value) => /^(yes|no|y|n)$/i.test(value),
        ),
      );
    const collected = preserveCredential ? undefined : await collectModel(io);
    const ai = collected ?? currentConfig!.ai;
    const browser = currentConfig?.browser.backend ?? "camofox";
    const sourceCount = currentConfig?.sources.length ?? 0;
    const dailyQuota = currentConfig?.application.maxApplicationsPerDay ?? 5;
    const concurrency = currentConfig?.application.maxConcurrent ?? 1;
    const sourceState = sourceCount
      ? `${sourceCount} existing source configuration(s) preserved; registry readiness varies by adapter`
      : "no source URLs configured, so scanning is not production-ready";
    stdout.write(
      `\nConfiguration preview (no changes written)\nActive profile: ${slug} (configured)\nAI: ${ai.provider} / ${ai.model}${ai.baseUrl ? ` at ${ai.baseUrl}` : ""} (configured); API key <configured, hidden>, stored via ${collected ? "file:secrets/model-api-key" : ai.apiKey}\nBrowser: ${browser}, headless (existing/default)\nSources: exact source registry preserved; ${sourceState}\nCriteria: existing/default title, location, age, keyword, and authorization filters remain active\nApplications: ${currentConfig?.application.enabled ? "enabled by existing configuration" : "disabled by default"}; daily quota ${dailyQuota}, concurrency ${concurrency}; adapter allowlist preserved\nSafety: receipts required; CAPTCHA retries fail closed to automation_blocked; unknown required answers, authentication, and legal controls fail closed\nIntegrations: Hermes remains optional and ${currentConfig?.integrations.hermes.enabled ? "enabled by existing configuration" : "disabled by default"}\nStatus: profile and AI are configured; unchanged sections remain existing/default; source scanning and application adapters are not production-ready until their separate readiness gates pass.\n`,
    );
    if (
      !yes(
        await required(io, "Commit this configuration? [yes/no]: ", (value) =>
          /^(yes|no|y|n)$/i.test(value),
        ),
      )
    )
      throw new Error("Setup cancelled; no changes were written.");

    if (!existingHome) {
      await initHome(home);
      createdHome = true;
      const store = new Store(path.join(home, "jobscan.db"));
      store.close();
    }
    const config = await loadConfig(home);
    const profiles = new ProfileStore(home);
    try {
      profiles.create(slug, targetRole);
      const facts = [
        fact("identity-name", "identity.name", name),
        fact("identity-email", "identity.email", email),
        fact("current-location", "contact.location", location),
        fact("work-authorized", "legal.work_authorized", workAuthorized),
        fact("requires-sponsorship", "legal.requires_sponsorship", sponsorship),
        fact(
          "target-locations",
          "application.target_locations",
          targetLocations,
        ),
        fact("remote-preference", "application.remote", remote),
        fact("relocation-preference", "application.relocation", relocation),
      ];
      for (const item of facts)
        profiles.addFact(slug, { ...item, ownership: { profile: slug } });
      const profile = profiles.show(slug);
      const destination = path.join(
        home,
        "profiles",
        profile.id,
        "source-documents",
        "resume.md",
      );
      await copyFile(resumePath, destination);
      await chmod(destination, 0o600);
      if (activate) profiles.activate(slug);
    } catch (error) {
      if (createdHome) await rm(home, { recursive: true, force: true });
      throw error;
    } finally {
      profiles.close();
    }
    const secretFile = path.join(home, "secrets", "model-api-key");
    if (collected) {
      await mkdir(path.dirname(secretFile), { recursive: true, mode: 0o700 });
      await writeFile(secretFile, `${collected.apiKey}\n`, { mode: 0o600 });
      await chmod(secretFile, 0o600);
    }
    await writeConfig(home, {
      ...config,
      activeProfile: slug,
      ai: {
        provider: ai.provider,
        model: ai.model,
        baseUrl: ai.baseUrl,
        apiKey: collected ? "file:secrets/model-api-key" : ai.apiKey,
      },
    });
    if (createdHome && provisionDefaults) {
      try {
        await provisionDefaults();
      } catch (error) {
        await rm(home, { recursive: true, force: true });
        throw error;
      }
    }
    await mkdir(home, { recursive: true, mode: 0o700 });
    await chmod(home, 0o700);

    stdout.write(
      `\nProfile ${slug} created${activate ? " and activated" : " as a draft"}. Global setup defaults were preserved.\n`,
    );
    printNextCommands(slug, home);
  } finally {
    io.close();
  }
}

function printNextCommands(slug: string, home: string) {
  stdout.write(
    `Profile readiness: jobscan --home ${home} profile validate ${slug} --for resume\n`,
  );
  stdout.write(`Review: jobscan --home ${home} profile show ${slug}\n`);
  stdout.write(
    `Correct: jobscan --home ${home} profile fact amend ${slug} <fact-id> --value <json> --provenance owner:correction\n`,
  );
  stdout.write(
    `Supersede: jobscan --home ${home} profile fact supersede ${slug} <fact-id> --id <new-id> --field <field> --value <json>\n`,
  );
  stdout.write(
    `Manage: jobscan --home ${home} profile list | activate ${slug} | archive ${slug}\n`,
  );
  stdout.write(
    "Profile readiness does not imply source, model, or application readiness.\n",
  );
}
