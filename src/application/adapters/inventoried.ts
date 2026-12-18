import { ashbyAdapter } from "./ashby.js";
import { eightfoldAdapter } from "./eightfold.js";
import { greenhouseAdapter } from "./greenhouse.js";
import { leverAdapter } from "./lever.js";
import { AtsAdapterRegistry } from "./registry.js";
import { ripplingAdapter } from "./rippling.js";
import { smartRecruitersAdapter } from "./smartrecruiters.js";
import { workableAdapter } from "./workable.js";

export const inventoriedAdapters = Object.freeze([
  greenhouseAdapter,
  ashbyAdapter,
  leverAdapter,
  workableAdapter,
  smartRecruitersAdapter,
  eightfoldAdapter,
  ripplingAdapter,
]);

export const inventoriedAtsRegistry = new AtsAdapterRegistry(
  inventoriedAdapters,
);
