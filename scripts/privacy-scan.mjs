/* global console, process */
import { execFileSync, spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

const root = process.cwd();
const textLimit = 20 * 1024 * 1024;
const splitMarkers = (name) =>
  (process.env[name] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
const literalRules = [
  ...splitMarkers("JOBSCAN_PERSONAL_MARKERS").map((value) => [
    "personal-marker",
    value,
  ]),
  ...splitMarkers("JOBSCAN_PRIVATE_ANSWER_KEYS").map((value) => [
    "answer-bank-key",
    value,
  ]),
  ...splitMarkers("JOBSCAN_RESUME_MARKERS").map((value) => [
    "resume-marker",
    value,
  ]),
];
const rules = [
  ["home-path", /\/home\/[A-Za-z0-9._-]+\//i],
  ["cloud-key", /AKIA[0-9A-Z]{16}/],
  ["github-token", /gh[pousr]_[A-Za-z0-9_]{20,}/],
  ["private-key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["email", /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i],
  ["phone", /(?:\+?1[-. (]*)?(?:[2-9][0-9]{2})[-. )]+[0-9]{3}[-. ]+[0-9]{4}\b/],
  [
    "address",
    /\b[0-9]{1,6}\s+[A-Za-z][A-Za-z .'-]{2,}\s(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct),?\s+[A-Za-z .'-]+,?\s+[A-Z]{2}\s+[0-9]{5}(?:-[0-9]{4})?\b/i,
  ],
  ["cookie", /\b(?:set-cookie|cookie)\s*(?:=|:\s*["'])\s*["']?[^\s;"']{8,}/i],
  [
    "token",
    /\b(?:access[_-]?token|refresh[_-]?token|api[_-]?key|secret)\s*(?:=|:\s*["'])\s*["']?[^\s"']{8,}/i,
  ],
  [
    "captcha",
    /\b(?:g-recaptcha-response|h-captcha-response|captcha[_-]?(?:response|payload|token))\s*(?:=|:\s*["'])\s*["']?[^\s"']{8,}/i,
  ],
  [
    "employer-receipt",
    /\b(?:portal[_ -]?status|employer[_ -]?receipt|confirmation[_ -]?number)\s*[:=]\s*["']?(?:application\s+submitted|submitted|received|[A-Z0-9-]{8,})/i,
  ],
];

const fixturePath = (name) =>
  /(?:^|\/)(?:fixtures|tests)(?:\/|$)/.test(name.replaceAll("\\", "/"));
const narrowlyAllowed = (label, name, kind, match) =>
  (kind === "email" && match.toLowerCase() === "candidate@example.com") ||
  ((fixturePath(name) || /fixture/i.test(label)) &&
    ((kind === "email" &&
      /@(?:[a-z0-9.-]*example\.(?:test|invalid)|synthetic\.test)$/i.test(
        match,
      )) ||
      (kind === "phone" &&
        /(?:555[-. ]*01[0-9]{2}|867[-. ]*5309)$/.test(match)) ||
      ["cookie", "token", "captcha", "employer-receipt"].includes(kind)));

let findings = 0;
function isLikelyBinary(file) {
  const descriptor = openSync(file, "r");
  try {
    const sample = Buffer.alloc(8192);
    const bytesRead = readSync(descriptor, sample, 0, sample.length, 0);
    return sample.subarray(0, bytesRead).includes(0);
  } finally {
    closeSync(descriptor);
  }
}

function scanBytes(label, name, bytes) {
  if (bytes.length > textLimit || bytes.includes(0)) return;
  if (name.replaceAll("\\", "/").endsWith("scripts/privacy-scan.mjs")) return;
  const text = bytes.toString("utf8");
  for (const [kind, pattern] of rules) {
    const match = text.match(pattern)?.[0];
    if (match && !narrowlyAllowed(label, name, kind, match)) {
      console.error(
        `privacy scan failed [${label}] ${name}: ${kind} (value redacted)`,
      );
      findings += 1;
    }
  }
  for (const [kind, marker] of literalRules) {
    if (text.toLocaleLowerCase().includes(marker.toLocaleLowerCase())) {
      console.error(
        `privacy scan failed [${label}] ${name}: ${kind} (value redacted)`,
      );
      findings += 1;
    }
  }
}

function walk(label, target, base = target) {
  const info = statSync(target, { throwIfNoEntry: false });
  if (!info) throw new Error(`scan input does not exist: ${target}`);
  if (info.isDirectory()) {
    for (const entry of readdirSync(target, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      if (
        [
          ".git",
          ".hermes",
          "node_modules",
          "dist",
          "coverage",
          ".jobscan",
        ].includes(entry.name)
      )
        continue;
      walk(label, path.join(target, entry.name), base);
    }
    return;
  }
  if (info.isFile() && info.size > textLimit && !isLikelyBinary(target))
    throw new Error(
      `refusing to pass unscanned over-limit file [${label}] ${path.relative(base, target) || path.basename(target)}`,
    );
  if (info.isFile() && info.size <= textLimit)
    scanBytes(
      label,
      path.relative(base, target) || path.basename(target),
      readFileSync(target),
    );
}

function scanArchive(label, archive) {
  const temporary = mkdtempSync(
    path.join(tmpdir(), "jobscan-privacy-archive-"),
  );
  try {
    const listed = execFileSync("tar", ["-tf", archive], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    if (
      listed.some(
        (name) => path.isAbsolute(name) || name.split(/[\\/]/).includes(".."),
      )
    )
      throw new Error("archive contains an unsafe path");
    execFileSync("tar", ["-xf", archive, "-C", temporary], { stdio: "ignore" });
    walk(label, temporary);
    if (label === "image-archive") {
      for (const name of listed.filter((entry) =>
        /(?:^|\/)layer\.tar$/.test(entry),
      )) {
        const layer = path.join(temporary, name);
        if (statSync(layer, { throwIfNoEntry: false })?.isFile())
          scanArchive(label, layer);
      }
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function scanGitHistory() {
  const commits = execFileSync("git", ["rev-list", "--all"], {
    cwd: root,
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter(Boolean);
  let blobs = 0;
  let bytes = 0;
  for (const commit of commits) {
    const names = execFileSync(
      "git",
      ["ls-tree", "-r", "--name-only", commit],
      { cwd: root, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
    )
      .split("\n")
      .filter((name) => name && name !== "package-lock.json");
    for (const name of names) {
      const read = spawnSync("git", ["show", `${commit}:${name}`], {
        cwd: root,
        encoding: null,
        maxBuffer: textLimit + 1,
      });
      if (read.status === 0 && read.stdout) {
        scanBytes("full-git-history", name, read.stdout);
        blobs += 1;
        bytes += read.stdout.length;
      }
    }
  }
  console.log(
    `privacy history coverage: commits=${commits.length} blobs=${blobs} bytes=${bytes}`,
  );
}

const args = process.argv.slice(2);
try {
  if (args[0] === "--surface")
    walk(args[1] ?? "surface", path.resolve(args[2] ?? "."));
  else if (args[0] === "--image-archive")
    scanArchive("image-archive", path.resolve(args[1] ?? ""));
  else if (args[0] === "--archive")
    scanArchive(args[1] ?? "archive", path.resolve(args[2] ?? ""));
  else if (args[0] === "--git-history") scanGitHistory();
  else
    throw new Error(
      "usage: privacy-scan.mjs --surface LABEL PATH | --archive LABEL FILE | --image-archive FILE | --git-history",
    );
} catch (error) {
  console.error(
    `privacy scan input failure: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 2;
}
if (findings > 0) process.exitCode = 1;
