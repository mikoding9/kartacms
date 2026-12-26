/** Which of the first steps the signed-in person has done themselves. */
export interface FirstSteps {
  data: boolean;
  style: boolean;
  map: boolean;
  share: boolean;
}

/** GET /api/stats (D-145). Admin-only figures are null for other users. */
export interface Stats {
  layers: number;
  maps: number;
  styles: number;
  users: number | null;
  storageBytes: number | null;
  jobs: { running: number; failed24h: number } | null;
  /** Null for who can't add layers. */
  firstSteps: FirstSteps | null;
}
