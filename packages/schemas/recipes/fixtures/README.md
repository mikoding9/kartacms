# Shared cases for recipes

`recipes.json` has recipes with what a check of them must find (D-253). Whatever checks recipes can run through them; `apps/karta-worker/tests/test_recipes_unit.py` does so for the worker's check, `apps/karta-app/server/src/recipes/check.test.ts` for that of the server and the panel (`packages/schemas/typescript/src/recipe.ts`).

- `layers`: the layers the cases use, by a short name. In a recipe `"$name"` stands for that layer's id. `key` is the primary key. `karta_fid` is Karta's own number and never a field, whichever layer has it; a source's field called `geom` is dropped, since the made layer has its own.
- `cases`: each has a `recipe` and either `steps`, the geometry family and the fields after the source and after each step, or `refused`: the step that doesn't fit (counted from 1), or `null` when the recipe itself can't be read.

`raster_and_tools.json` has those with rasters and custom tools (D-255, D-256), in the same form, with these differences:

- A layer has a `kind`. A raster has no fields; `categorical` marks one of class codes, and `refused` one that can't be used at all, such as a picture.
- `tools`: the manifests of the tools there are, by name.
- Each shape of `steps` has its `kind` too, and a geometry family of `null` for a raster. `refused` is 0 for the source.
- "Shapes of several kinds" fit only where any shape does: not for `zonal`, and not for an input with a `geometry`.
