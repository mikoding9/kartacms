import { serve } from "@hono/node-server";
import { createApp } from "./app.js";

// Configuration from the environment is built properly in Milestone 1 step 4.
const port = Number(process.env.KARTA_PORT ?? 3000);
const hostname = process.env.KARTA_HOST ?? "127.0.0.1";

serve({ fetch: createApp().fetch, port, hostname }, (info) => {
  console.log(`karta-app listening on http://${info.address}:${info.port}`);
});
