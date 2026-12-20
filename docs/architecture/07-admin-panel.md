# Admin panel: screens and navigation

The agreed structure. Each heading is one item in the sidebar, in order. Visual design is left for the implementation phase.

## Before login

- **Login**: email and password (better-auth). The first admin comes from env variables at first start.
- **Shared map viewer**: a public page for a shared map.

## Maps (home screen)

- **Maps list**. On a new install it prompts to add a layer. New maps are private until shared (D-054).
- **Map editor**: live preview canvas; layers (order, visibility, opacity, style); basemap picker; share (public or by key).

## Layers

- **Layers list**
- **Add layer**: from a PostGIS table, an upload, or a remote source. The PostGIS list shows only the tables kartaCMS's database roles can read, and when it finds none it says that the database owner must grant access (D-047).
- **Layer detail**: metadata; data table; styles and style editor, with a live preview over the default basemap; publishing (mode, builds, cache and its maximum age); permissions; exports.
  - A **Refresh** button bumps the layer's revision after data was changed outside kartaCMS (D-042).
  - Switching a layer that has row rules to cached or published asks for confirmation and fails closed (D-055). The dialog lists the affected roles: each loses access to the layer, unless the admin grants it whole-layer read in the same dialog. Only admins can do it.
  - While a layer is cached or published, adding a row rule is disabled, with the reason shown.

## Assets

- **Icons and sprite sets**: upload SVG icons.
- **Fonts**: built-in and uploaded.
- **Basemaps**: vector styles and raster tiles, including ones that need a key. A new install has OpenFreeMap Liberty (default), Positron and Dark (D-046). The last default cannot be removed.

## Activity

- **Jobs**: status, progress, errors, retry.
- **Uploads**

## Access (admins only)

- **Users**
- **Roles and permissions**: per layer, with row rules for layers in live mode.
- **API keys**. Where a key is revoked, the screen states that it stops working within about 5 minutes at worst, usually within seconds (D-044).

## Settings (admins only)

- **Instance**: public addresses, storage, default basemap.
- **About**: version, licence.

The map editor and the layer detail are where most of the work, and most of the frontend effort, will be.
