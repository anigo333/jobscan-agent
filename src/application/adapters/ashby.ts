import {
  appendApplicationPath,
  fixtureTestedAdapter,
  nativeControl,
} from "./shared.js";

export const ashbyAdapter = fixtureTestedAdapter({
  id: "ashby",
  hosts: [/(?:^|\.)ashbyhq\.com$/, /(?:^|\.)ashby\.example\.test$/],
  marker: /ashby|application-link/i,
  locate: (input) => appendApplicationPath(input, "/application"),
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
