# Browser tests

The journeys that kartaCMS must never break, in Chromium, Firefox and WebKit (D-216). WebKit stands in for Safari, but isn't Safari.

```sh
docker compose -f deploy/compose.build.yaml build
export KARTA_APP_IMAGE=kartacms/karta-app:local KARTA_WORKER_IMAGE=kartacms/karta-worker:local
scripts/browser-tests-stack.sh up
pnpm --filter @karta/browser-tests exec playwright install
pnpm test:browsers                       # everything
pnpm test:browsers visit --project=webkit # one file in one browser
scripts/browser-tests-stack.sh down
```

The report is in `.browser-tests/results/report`.

On Linux without a display, start the tests with `xvfb-run -a`, as CI does: Firefox has no WebGL otherwise, and no map draws.

- **A test does in the browser what it is about,** and prepares the rest through the API (`support/api.ts`). It makes its own data with `unique()` names, so tests run beside each other and again on the same stack.
- **Find things as people do:** by role, label and text. Never by class name, and no fixed waiting times.
- **A map is checked by its pixels:** `expectColour` looks for the colour that the test gave its layer.
- **Visitors' pages** are tagged `@phone`, so they also run at a phone's size, and end with `expectAccessible`.
- **No test reads another server.** Requests to other addresses are refused.
- **About twelve journeys, not hundreds.** Details belong in the unit and integration tests.
