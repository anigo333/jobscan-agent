import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (
      ["node_modules", ".git", ".hermes", "dist", "__pycache__"].includes(
        e.name,
      )
    )
      continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await files(p)));
    else out.push(p);
  }
  return out;
}
test("repository contains no secrets, private home paths, or personal identifiers", async () => {
  const patterns = [
    /\/home\/[a-z0-9._-]+\//i,
    /gh[pousr]_[A-Za-z0-9_]{20,}/,
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\b(?:password|api[_-]?key|secret|token)\s*[:=]\s*["'][^"']{8,}["']/i,
  ];
  const hits: string[] = [];
  for (const file of await files(process.cwd())) {
    if (/package-lock\.json$/.test(file)) continue;
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const p of patterns)
      if (p.test(text))
        hits.push(`${path.relative(process.cwd(), file)} matched ${p.source}`);
  }
  assert.deepEqual(hits, []);
});
