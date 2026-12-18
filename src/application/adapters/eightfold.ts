import { fixtureTestedAdapter, nativeControl, samePage } from "./shared.js";

export const eightfoldAdapter = fixtureTestedAdapter({
  id: "eightfold",
  hosts: [/(?:^|\.)eightfold\.ai$/, /(?:^|\.)eightfold\.example\.test$/],
  marker: /eightfold|exact-apply-now/i,
  locate: (input) => samePage(input, "branded-wrapper"),
  normalize: (control) =>
    control.widget === "react-select"
      ? { ...nativeControl(control), optionScope: "aria-controls" }
      : nativeControl(control),
});
