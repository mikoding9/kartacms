import { SWRConfig } from "swr";
import { Route, Switch } from "wouter";
import { fetcher } from "./api/client.ts";
import { LoginPage } from "./auth/LoginPage.tsx";
import { RequireSession } from "./auth/RequireSession.tsx";
import { AddLayerPage } from "./layers/AddLayerPage.tsx";
import { LayerDetailPage } from "./layers/LayerDetailPage.tsx";
import { LayersPage } from "./layers/LayersPage.tsx";
import { AppShell } from "./layout/AppShell.tsx";
import { MapsHomePage } from "./pages/MapsHomePage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";

/** Routes of the admin panel (docs/architecture/07-admin-panel.md). */
export function App() {
  return (
    <SWRConfig value={{ fetcher, revalidateOnFocus: false }}>
      <Switch>
        <Route path="/login" component={LoginPage} />
        <Route>
          <RequireSession>
            <AppShell>
              <Switch>
                <Route path="/" component={MapsHomePage} />
                <Route path="/layers" component={LayersPage} />
                <Route path="/layers/new" component={AddLayerPage} />
                <Route path="/layers/:id">{(params) => <LayerDetailPage id={params.id} />}</Route>
                <Route component={NotFoundPage} />
              </Switch>
            </AppShell>
          </RequireSession>
        </Route>
      </Switch>
    </SWRConfig>
  );
}
