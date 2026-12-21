import { SWRConfig } from "swr";
import { Route, Switch } from "wouter";
import { AdminOnly } from "./access/AdminOnly.tsx";
import { ApiKeysPage } from "./access/ApiKeysPage.tsx";
import { RolePage, RolesPage } from "./access/RolesPage.tsx";
import { UsersPage } from "./access/UsersPage.tsx";
import { AccountPage } from "./account/AccountPage.tsx";
import { JobDetailPage } from "./activity/JobDetailPage.tsx";
import { JobsPage } from "./activity/JobsPage.tsx";
import { UploadDetailPage, UploadsPage } from "./activity/UploadsPage.tsx";
import { fetcher } from "./api/client.ts";
import { FontsPage } from "./assets/FontsPage.tsx";
import { IconsPage } from "./assets/IconsPage.tsx";
import { InvitePage } from "./auth/InvitePage.tsx";
import { LoginPage } from "./auth/LoginPage.tsx";
import { RequireSession } from "./auth/RequireSession.tsx";
import { MyExportsPage } from "./exports/MyExportsPage.tsx";
import { AddLayerPage } from "./layers/AddLayerPage.tsx";
import { LayerDetailPage } from "./layers/LayerDetailPage.tsx";
import { LayersPage } from "./layers/LayersPage.tsx";
import { AppShell } from "./layout/AppShell.tsx";
import { MapEditorPage } from "./maps/MapEditorPage.tsx";
import { MapsHomePage } from "./maps/MapsHomePage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { BasemapsPage } from "./settings/BasemapsPage.tsx";

/**
 * Routes of the admin panel (docs/architecture/07-admin-panel.md). Admin-only
 * screens are wrapped in AdminOnly, for non-admins who reach them by URL (D-085).
 */
export function App() {
  return (
    <SWRConfig value={{ fetcher, revalidateOnFocus: false }}>
      <Switch>
        <Route path="/login" component={LoginPage} />
        <Route path="/invite/:token">
          {(params) => <InvitePage token={params.token} kind="invite" />}
        </Route>
        <Route path="/reset-password/:token">
          {(params) => <InvitePage token={params.token} kind="reset" />}
        </Route>
        <Route>
          <RequireSession>
            <AppShell>
              <Switch>
                <Route path="/" component={MapsHomePage} />
                <Route path="/maps/:id">{(params) => <MapEditorPage id={params.id} />}</Route>
                <Route path="/layers" component={LayersPage} />
                <Route path="/layers/new">
                  <AdminOnly>
                    <AddLayerPage />
                  </AdminOnly>
                </Route>
                <Route path="/layers/:id">{(params) => <LayerDetailPage id={params.id} />}</Route>
                <Route path="/layers/:id/data">
                  {(params) => <LayerDetailPage id={params.id} tab="data" />}
                </Route>
                <Route path="/layers/:id/publishing">
                  {(params) => <LayerDetailPage id={params.id} tab="publishing" />}
                </Route>
                <Route path="/layers/:id/permissions">
                  {(params) => (
                    <AdminOnly>
                      <LayerDetailPage id={params.id} tab="permissions" />
                    </AdminOnly>
                  )}
                </Route>
                <Route path="/layers/:id/styles/:styleId?">
                  {(params) => (
                    <LayerDetailPage id={params.id} tab="styles" styleId={params.styleId} />
                  )}
                </Route>
                <Route path="/assets/icons">
                  <AdminOnly>
                    <IconsPage />
                  </AdminOnly>
                </Route>
                <Route path="/assets/fonts">
                  <AdminOnly>
                    <FontsPage />
                  </AdminOnly>
                </Route>
                <Route path="/activity/jobs">
                  <AdminOnly>
                    <JobsPage />
                  </AdminOnly>
                </Route>
                <Route path="/activity/jobs/:id">
                  {(params) => (
                    <AdminOnly>
                      <JobDetailPage id={params.id} />
                    </AdminOnly>
                  )}
                </Route>
                <Route path="/activity/uploads">
                  <AdminOnly>
                    <UploadsPage />
                  </AdminOnly>
                </Route>
                <Route path="/activity/uploads/:id">
                  {(params) => (
                    <AdminOnly>
                      <UploadDetailPage id={params.id} />
                    </AdminOnly>
                  )}
                </Route>
                <Route path="/access/users">
                  <AdminOnly>
                    <UsersPage />
                  </AdminOnly>
                </Route>
                <Route path="/access/roles">
                  <AdminOnly>
                    <RolesPage />
                  </AdminOnly>
                </Route>
                <Route path="/access/roles/:id">
                  {(params) => (
                    <AdminOnly>
                      <RolePage id={params.id} />
                    </AdminOnly>
                  )}
                </Route>
                <Route path="/exports" component={MyExportsPage} />
                <Route path="/access/api-keys" component={ApiKeysPage} />
                <Route path="/account" component={AccountPage} />
                <Route path="/settings/basemaps">
                  <AdminOnly>
                    <BasemapsPage />
                  </AdminOnly>
                </Route>
                <Route component={NotFoundPage} />
              </Switch>
            </AppShell>
          </RequireSession>
        </Route>
      </Switch>
    </SWRConfig>
  );
}
