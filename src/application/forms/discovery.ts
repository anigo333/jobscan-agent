import type { AtsAdapter, NormalizedControl } from "../adapters/types.js";
import { normalizeGenericControls } from "../../browser/controls.js";
import type { BrowserTransport } from "../../browser/runtime.js";

export async function discoverNormalizedControls(
  transport: BrowserTransport,
  adapter: AtsAdapter,
): Promise<readonly NormalizedControl[]> {
  if (!transport.discoverControls)
    throw new Error("browser backend does not support control discovery");
  const generic = normalizeGenericControls(await transport.discoverControls());
  return adapter.normalizeControls(generic);
}
