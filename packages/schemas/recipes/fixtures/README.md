# Shared cases for recipes

`recipes.json` has recipes with what a check of them must find (D-253). Whatever checks recipes can run through them; `apps/karta-worker/tests/test_recipes_unit.py` does so for the worker's check, `apps/karta-app/server/src/recipes/check.test.ts` for that of the server and the panel (`packages/schemas/typescript/src/recipe.ts`).

- `layers`: the layers the cases use, by a short name. In a recipe `"$name"` stands for that layer's id. `key` is the primary key. `karta_fid` is Karta's own number and never a field, whichever layer has it; a source's field called `geom` is dropped, since the made layer has its own.
- `cases`: each has a `recipe` and either `steps`, the geometry family and the fields after the source and after each step, or `refused`: the step that doesn't fit (counted from 1), or `null` when the recipe itself can't be read.
