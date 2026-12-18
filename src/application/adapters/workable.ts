import {
  appendApplicationPath,
  fixtureTestedAdapter,
  nativeControl,
} from "./shared.js";

export const workableAdapter = fixtureTestedAdapter({
  id: "workable",
  hosts: [/(?:^|\.)workable\.com$/, /(?:^|\.)workable\.example\.test$/],
  marker: /workable/i,
  locate: (input) => appendApplicationPath(input, "/apply"),
  normalize: nativeControl,
});
