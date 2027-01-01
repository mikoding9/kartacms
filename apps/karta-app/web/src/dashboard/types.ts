import type * as Api from "../generated/api.ts";

/** Which of the first steps the signed-in person has done themselves. */
export type FirstSteps = NonNullable<Stats["firstSteps"]>;

/** GET /api/stats (D-145). Admin-only figures are null for other users. */
export type Stats = Api.Stats;
