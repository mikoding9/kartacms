# Shared cases for recipes

`recipes.json` has recipes with what a check of them must find (D-253). Whatever checks recipes can run through them; the worker does in `apps/karta-worker/tests/test_recipes_unit.py`.

- `layers`: the layers the cases use, by a short name. In a recipe `"$name"` stands for that layer's id. `key` is the primary key; `karta_fid` and `fid` are numbers Karta gave, so they are not among the fields of a result.
- `cases`: each has a `recipe` and either `steps`, the geometry family and the fields after the source and after each step, or `refused`: the step that doesn't fit (counted from 1, 0 for the source layer), or `null` when the recipe itself can't be read.
