import { lazy, Suspense } from "react";
import { SWRConfig } from "swr";
import { Route, Switch } from "wouter";
import { AdminOnly, ManagersOnly } from "./access/AdminOnly.tsx";
import { ApiKeysPage } from "./access/ApiKeysPage.tsx";
import { TeamPage } from "./access/TeamPage.tsx";
import { TeamsPage } from "./access/TeamsPage.tsx";
import { UsersPage } from "./access/UsersPage.tsx";
import { AccountPage } from "./account/AccountPage.tsx";
import { JobDetailPage } from "./activity/JobDetailPage.tsx";
import { JobsPage } from "./activity/JobsPage.tsx";
import { UploadDetailPage, UploadsPage } from "./activity/UploadsPage.tsx";
import { fetcher } from "./api/client.ts";
import { FontsPage } from "./assets/FontsPage.tsx";
import { IconsPage } from "./assets/IconsPage.tsx";
import { AuditLogPage } from "./audit/AuditLogPage.tsx";
import { InvitePage } from "./auth/InvitePage.tsx";
import { LoginPage } from "./auth/LoginPage.tsx";
import { RequireSession } from "./auth/RequireSession.tsx";
import { DashboardPage } from "./dashboard/DashboardPage.tsx";
import { zodWithoutEval } from "./docs/zodWithoutEval.ts";
import { MyExportsPage } from "./exports/MyExportsPage.tsx";
import { FilesIndex } from "./files/FilesTabs.tsx";
import { LayersPage } from "./layers/LayersPage.tsx";
import { AppShell } from "./layout/AppShell.tsx";
import { PageError } from "./layout/PageError.tsx";
import { MapsHomePage } from "./maps/MapsHomePage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { BasemapsPage } from "./settings/BasemapsPage.tsx";
import { CataloguePage } from "./settings/CataloguePage.tsx";
import { WebhookPage } from "./settings/WebhookPage.tsx";
import { WebhooksPage } from "./settings/WebhooksPage.tsx";
import { ThemeSync } from "./theme/theme.ts";
import { Spinner } from "./ui/index.tsx";

// The pages that show a map bring MapLibre and more than the rest of the panel together.
const LayerDetailPage = lazy(() =>
  import("./layers/LayerDetailPage.tsx").then((m) => ({ default: m.LayerDetailPage })),
);
const MapEditorPage = lazy(() =>
  import("./maps/MapEditorPage.tsx").then((m) => ({ default: m.MapEditorPage })),
);
const PhotoImportPage = lazy(() =>
  import("./photoImport/PhotoImportPage.tsx").then((m) => ({ default: m.PhotoImportPage })),
);
// These bring the forms for every kind of source, and the recipe editor.
const AddLayerPage = lazy(() =>
  import("./layers/AddLayerPage.tsx").then((m) => ({ default: m.AddLayerPage })),
);
const EditRecipePage = lazy(() =>
  import("./recipes/pages.ts").then((m) => ({ default: m.EditRecipePage })),
);

const ToolsPage = lazy(() =>
  import("./settings/ToolsPage.tsx").then((m) => ({ default: m.ToolsPage })),
);

/** The API reference brings Scalar; it loads only when someone opens it (D-108). */
const ApiReferencePage = lazy(() => {
  zodWithoutEval();
  return import("./docs/ApiReferencePage.tsx");
});

/**
 * Routes of the admin panel (docs/architecture/07-admin-panel.md). Admin-only
 * screens are wrapped in AdminOnly, for non-admins who reach them by URL (D-085).
 * The API reference is public, outside the session guard and the shell (D-108).
 */
export function App() {
  return (
    <SWRConfig value={{ fetcher, revalidateOnFocus: false }}>
      <ThemeSync />
      <PageError>
        <Switch>
          <Route path="/login" component={LoginPage} />
          <Route path="/invite/:token">
            {(params) => <InvitePage token={params.token} kind="invite" />}
          </Route>
          <Route path="/reset-password/:token">
            {(params) => <InvitePage token={params.token} kind="reset" />}
          </Route>
          <Route path="/docs/api">
            <Suspense
              fallback={
                <div className="flex min-h-screen items-center justify-center">
                  <Spinner label="Loading" />
                </div>
              }
            >
              <ApiReferencePage />
            </Suspense>
          </Route>
          <Route>
            <RequireSession>
              <AppShell>
                <Switch>
                  <Route path="/" component={DashboardPage} />
                  <Route path="/maps" component={MapsHomePage} />
                  <Route path="/maps/:id">{(params) => <MapEditorPage id={params.id} />}</Route>
                  <Route path="/layers" component={LayersPage} />
                  <Route path="/layers/new">
                    <ManagersOnly>
                      <AddLayerPage />
                    </ManagersOnly>
                  </Route>
                  <Route path="/layers/:id">{(params) => <LayerDetailPage id={params.id} />}</Route>
                  <Route path="/layers/:id/data">
                    {(params) => <LayerDetailPage id={params.id} tab="data" />}
                  </Route>
                  <Route path="/layers/:id/photos/:importId?">
                    {(params) => (
                      <ManagersOnly>
                        <PhotoImportPage
                          key={params.id}
                          layerId={params.id}
                          importId={params.importId}
                        />
                      </ManagersOnly>
                    )}
                  </Route>
                  <Route path="/layers/:id/recipe">
                    {(params) => (
                      <ManagersOnly>
                        <EditRecipePage key={params.id} id={params.id} />
                      </ManagersOnly>
                    )}
                  </Route>
                  <Route path="/layers/:id/fields">
                    {(params) => <LayerDetailPage id={params.id} tab="fields" />}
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
                  <Route path="/assets/icons/:slug?">
                    {(params) => (
                      <AdminOnly>
                        <IconsPage slug={params.slug} />
                      </AdminOnly>
                    )}
                  </Route>
                  <Route path="/assets/fonts">
                    <AdminOnly>
                      <FontsPage />
                    </AdminOnly>
                  </Route>
                  <Route path="/jobs">
                    <ManagersOnly>
                      <JobsPage />
                    </ManagersOnly>
                  </Route>
                  <Route path="/jobs/:id">
                    {(params) => (
                      <ManagersOnly>
                        <JobDetailPage id={params.id} />
                      </ManagersOnly>
                    )}
                  </Route>
                  <Route path="/files/uploads">
                    <ManagersOnly>
                      <UploadsPage />
                    </ManagersOnly>
                  </Route>
                  <Route path="/files/uploads/:id">
                    {(params) => (
                      <ManagersOnly>
                        <UploadDetailPage id={params.id} />
                      </ManagersOnly>
                    )}
                  </Route>
                  <Route path="/access/users">
                    <AdminOnly>
                      <UsersPage />
                    </AdminOnly>
                  </Route>
                  <Route path="/access/teams">
                    <AdminOnly>
                      <TeamsPage />
                    </AdminOnly>
                  </Route>
                  <Route path="/access/teams/:id">
                    {(params) => (
                      <AdminOnly>
                        <TeamPage id={params.id} />
                      </AdminOnly>
                    )}
                  </Route>
                  <Route path="/files" component={FilesIndex} />
                  <Route path="/files/exports" component={MyExportsPage} />
                  <Route path="/access/api-keys" component={ApiKeysPage} />
                  <Route path="/account" component={AccountPage} />
                  <Route path="/assets/basemaps">
                    <AdminOnly>
                      <BasemapsPage />
                    </AdminOnly>
                  </Route>
                  <Route path="/access/audit">
                    <AdminOnly>
                      <AuditLogPage />
                    </AdminOnly>
                  </Route>
                  <Route path="/settings/catalogue">
                    <AdminOnly>
                      <CataloguePage />
                    </AdminOnly>
                  </Route>
                  <Route path="/settings/tools">
                    <AdminOnly>
                      <ToolsPage />
                    </AdminOnly>
                  </Route>
                  <Route path="/settings/webhooks">
                    <AdminOnly>
                      <WebhooksPage />
                    </AdminOnly>
                  </Route>
                  <Route path="/settings/webhooks/:id">
                    {(params) => (
                      <AdminOnly>
                        <WebhookPage id={params.id} />
                      </AdminOnly>
                    )}
                  </Route>
                  <Route component={NotFoundPage} />
                </Switch>
              </AppShell>
            </RequireSession>
          </Route>
        </Switch>
      </PageError>
    </SWRConfig>
  );
}
