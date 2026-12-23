/** GET /api/stats (D-145). Admin-only figures are null for other users. */
export interface Stats {
  layers: number;
  maps: number;
  styles: number;
  users: number | null;
  storageBytes: number | null;
  jobs: { running: number; failed24h: number } | null;
}
