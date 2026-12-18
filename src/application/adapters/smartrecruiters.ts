import {
  appendApplicationPath,
  fixtureTestedAdapter,
  nativeControl,
} from "./shared.js";

export const smartRecruitersAdapter = fixtureTestedAdapter({
  id: "smartrecruiters",
  hosts: [
    /(?:^|\.)smartrecruiters\.com$/,
    /(?:^|\.)smartrecruiters\.example\.test$/,
  ],
  marker: /smartrecruiters/i,
  locate: (input) => appendApplicationPath(input, "/apply"),
  normalize: nativeControl,
});
