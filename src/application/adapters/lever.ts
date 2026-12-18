import {
  appendApplicationPath,
  fixtureTestedAdapter,
  nativeControl,
} from "./shared.js";

export const leverAdapter = fixtureTestedAdapter({
  id: "lever",
  hosts: [/(?:^|\.)lever\.co$/, /(?:^|\.)lever\.example\.test$/],
  marker: /lever/i,
  locate: (input) => appendApplicationPath(input, "/apply"),
  normalize: (control) =>
    control.kind === "submit" && /submit application/i.test(control.label ?? "")
      ? { ...nativeControl(control), semantic: "submit" }
      : nativeControl(control),
});
