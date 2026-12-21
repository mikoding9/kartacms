import { SWRConfig } from "swr";
import { Route, Switch } from "wouter";
import { ApiKeysPage } from "./access/ApiKeysPage.tsx";
import { JobDetailPage } from "./activity/JobDetailPage.tsx";
import { JobsPage } from "./activity/JobsPage.tsx";
import { UploadDetailPage, UploadsPage } from "./activity/UploadsPage.tsx";
import { fetcher } from "./api/client.ts";
import { FontsPage } from "./assets/FontsPage.tsx";
import { IconsPage } from "./assets/IconsPage.tsx";
import { LoginPage } from "./auth/LoginPage.tsx";
import { RequireSession } from "./auth/RequireSession.tsx";
import { AddLayerPage } from "./layers/AddLayerPage.tsx";
import { LayerDetailPage } from "./layers/LayerDetailPage.tsx";
import { LayersPage } from "./layers/LayersPage.tsx";
import { AppShell } from "./layout/AppShell.tsx";
import { MapEditorPage } from "./maps/MapEditorPage.tsx";
import { MapsHomePage } from "./maps/MapsHomePage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { BasemapsPage } from "./settings/BasemapsPage.tsx";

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
                <Route path="/maps/:id">{(params) => <MapEditorPage id={params.id} />}</Route>
                <Route path="/layers" component={LayersPage} />
                <Route path="/layers/new" component={AddLayerPage} />
                <Route path="/layers/:id">{(params) => <LayerDetailPage id={params.id} />}</Route>
                <Route path="/layers/:id/publishing">
                  {(params) => <LayerDetailPage id={params.id} tab="publishing" />}
                </Route>
                <Route path="/layers/:id/styles/:styleId?">
                  {(params) => (
                    <LayerDetailPage id={params.id} tab="styles" styleId={params.styleId} />
                  )}
                </Route>
                <Route path="/assets/icons" component={IconsPage} />
                <Route path="/assets/fonts" component={FontsPage} />
                <Route path="/activity/jobs" component={JobsPage} />
                <Route path="/activity/jobs/:id">
                  {(params) => <JobDetailPage id={params.id} />}
                </Route>
                <Route path="/activity/uploads" component={UploadsPage} />
                <Route path="/activity/uploads/:id">
                  {(params) => <UploadDetailPage id={params.id} />}
                </Route>
                <Route path="/access/api-keys" component={ApiKeysPage} />
                <Route path="/settings/basemaps" component={BasemapsPage} />
                <Route component={NotFoundPage} />
              </Switch>
            </AppShell>
          </RequireSession>
        </Route>
      </Switch>
    </SWRConfig>
  );
}
