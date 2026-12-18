import { fixtureTestedAdapter, nativeControl, samePage } from "./shared.js";

export const ripplingAdapter = fixtureTestedAdapter({
  id: "rippling",
  hosts: [/(?:^|\.)rippling\.com$/, /(?:^|\.)rippling\.example\.test$/],
  marker: /rippling/i,
  locate: samePage,
  normalize: (control) => {
    const normalized = nativeControl(control);
    if (
      /sms|text message/i.test(
        `${control.groupLabel ?? ""} ${control.label ?? ""}`,
      )
    )
      return { ...normalized, semantic: "communication" };
    return normalized;
  },
});
