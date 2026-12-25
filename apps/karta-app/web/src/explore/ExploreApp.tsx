/**
 * The public explore pages (D-122), part of the viewer page (D-073): no
 * sign-in, and nothing of the admin panel but its colour theme (D-150). Routes:
 * - /explore: the catalogue (CataloguePage)
 * - /explore/layers/:slug: one layer (LayerPage)
 */
import { LuCompass } from "react-icons/lu";
import { SWRConfig } from "swr";
import { Link, Route, Switch } from "wouter";
import { ThemeSync } from "../theme/theme.ts";
import { CataloguePage } from "./CataloguePage.tsx";
import { LayerPage } from "./LayerPage.tsx";
import { LookProvider, usePageLook } from "./look.ts";
import { BUTTON_SECONDARY, PageShell, StateMessage } from "./ui.tsx";

/** The routes, inside whatever wouter Router the caller provides (tests use a memory one). */
export function ExploreRoutes() {
  return (
    <Switch>
      <Route path="/explore" component={CataloguePage} />
      <Route path="/explore/" component={CataloguePage} />
      <Route path="/explore/layers/:slug">
        {(params) => <LayerPage key={params.slug} slug={params.slug} />}
      </Route>
      <Route>
        <PageShell>
          <StateMessage
            headingLevel={1}
            icon={<LuCompass aria-hidden className="size-6" />}
            title="This page does not exist."
            action={
              <Link href="/explore" className={BUTTON_SECONDARY}>
                See all maps and layers
              </Link>
            }
          />
        </PageShell>
      </Route>
    </Switch>
  );
}

function WithLook() {
  return (
    <LookProvider value={usePageLook()}>
      <ExploreRoutes />
    </LookProvider>
  );
}

export function ExploreApp() {
  return (
    <SWRConfig value={{ revalidateOnFocus: false, errorRetryCount: 2 }}>
      <ThemeSync />
      <WithLook />
    </SWRConfig>
  );
}
