import { readFile } from "node:fs/promises";
import * as path from "node:path";

export async function resolveModelApiKey(root: string, reference?: string) {
  if (!reference?.startsWith("file:"))
    throw new Error("model API key must use a file: reference");
  const file = path.resolve(root, reference.slice("file:".length));
  if (!file.startsWith(`${path.resolve(root)}${path.sep}`))
    throw new Error("model API key reference escapes JOBSCAN_HOME");
  const apiKey = (await readFile(file, "utf8")).trim();
  if (!apiKey) throw new Error("model API key file is empty");
  return apiKey;
}
