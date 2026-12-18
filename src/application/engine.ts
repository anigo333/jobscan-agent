import type { AtsAdapterRegistry } from "./adapters/registry.js";
import type {
  DetectionInput,
  JobIdentity,
  TargetObservation,
} from "./adapters/types.js";

export type PrepareApplicationInput = Readonly<{
  detection: DetectionInput;
  expected: JobIdentity;
  observeTarget: () => Promise<TargetObservation>;
  enterCandidateData: () => Promise<unknown>;
}>;

export class AtsApplicationEngine {
  constructor(readonly registry: AtsAdapterRegistry) {}

  async prepare(input: PrepareApplicationInput) {
    const { adapter } = await this.registry.detect(input.detection);
    const surface = await adapter.locateApplication(input.detection);
    if (surface.status !== "located")
      return { status: "surface-rejected" as const, reason: surface.reason };
    const target = await adapter.verifyTarget(
      await input.observeTarget(),
      input.expected,
    );
    if (target.status !== "verified")
      return { status: "target-rejected" as const, reason: target.reason };
    await input.enterCandidateData();
    return { status: "ready" as const, adapter, surface, target };
  }
}
