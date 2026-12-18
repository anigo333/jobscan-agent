#!/usr/bin/env node
/* global console, process */
import { access } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as path from "node:path";

const checkout = path.resolve(process.argv[2] ?? ".");
const source = path.join(checkout, "src/application/pre-submit-review.ts");

try {
  await access(source);
} catch {
  console.error(`RED: direct Stage 4D source is absent: ${source}`);
  process.exitCode = 1;
  process.exit();
}

await import(pathToFileURL(source).href);
console.log(`Direct Stage 4D source resolved: ${source}`);
