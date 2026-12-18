import type { AtsAdapter, NormalizedControl } from "../adapters/types.js";
import { normalizeGenericControls } from "../../browser/controls.js";
import type { BrowserTransport } from "../../browser/runtime.js";
import { pageControlObservationSchema } from "../../browser/transport-protocol.js";

export async function discoverNormalizedControls(
  transport: BrowserTransport,
  adapter: AtsAdapter,
): Promise<readonly NormalizedControl[]> {
  if (!transport.discoverControls)
    throw new Error("browser backend does not support control discovery");
  const parsed = pageControlObservationSchema.array().safeParse(
    await transport.discoverControls(),
  );
  if (!parsed.success)
    throw new TypeError(`invalid control discovery observation: ${parsed.error.message}`);
  const observations = parsed.data;
  const generic = normalizeGenericControls(observations);
  return adapter.normalizeControls(generic);
}
