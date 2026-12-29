/**
 * A recipe as someone sees it who can't open all of its layers (D-253). To be shown only:
 * the server refuses it when it is sent back.
 */
import type { Recipe, RecipeStat, RecipeStep } from "@karta/job-types/recipe";
import type { RowRule } from "@karta/job-types/row-rule";

/** A field at one point of the recipe. */
interface Name {
  /** What the reader sees in its place. */
  shown: string;
  /** It comes from a layer the reader can't open, so what is asked of it tells of that one. */
  secret: boolean;
}

/** The fields that a condition reads. */
function fieldsOf(where: RowRule): string[] {
  if ("all" in where) return where.all.flatMap(fieldsOf);
  if ("any" in where) return where.any.flatMap(fieldsOf);
  if ("not" in where) return fieldsOf(where.not);
  return "attr" in where ? [where.attr] : [];
}

/**
 * Leaves out what the recipe says of the layers in `hidden`, which gives an id to show for
 * each: their ids, the conditions on their fields, and what those fields are called.
 */
export function hideLayers(recipe: Recipe, hidden: ReadonlyMap<string, string>): Recipe {
  if (hidden.size === 0) return recipe;
  const sourceHidden = hidden.has(recipe.source);
  const madeUp = new Map<string, string>();
  const madeUpName = (name: string): string => {
    const known = madeUp.get(name);
    if (known !== undefined) return known;
    const next = `Hidden field ${madeUp.size + 1}`;
    madeUp.set(name, next);
    return next;
  };
  /** The fields that steps have added so far; any other is the source's own. */
  const added = new Map<string, Name>();
  const nameOf = (field: string): Name =>
    added.get(field) ??
    (sourceHidden ? { shown: madeUpName(field), secret: true } : { shown: field, secret: false });
  /** Adds a field made from a secret one, or not. A new name that is the old one tells it. */
  const add = (as: string, field: string | undefined, secret: boolean): string => {
    const shown = secret && as.toLowerCase() === field?.toLowerCase() ? madeUpName(as) : as;
    added.set(as, { shown, secret });
    return shown;
  };
  const stat = ({ op, field, as }: RecipeStat, from: (field: string) => Name, all: boolean) => {
    const read = field === undefined ? undefined : from(field);
    const shown = add(as, field, read?.secret ?? all);
    return read === undefined ? { op, as: shown } : { op, field: read.shown, as: shown };
  };
  const steps = recipe.steps.map((step): RecipeStep => {
    if (step.tool === "buffer") return step;
    if (step.tool === "filter") {
      const fields = fieldsOf(step.where);
      // Without a field it is about places alone, those of the source.
      const secret = fields.length === 0 ? sourceHidden : fields.some((f) => nameOf(f).secret);
      return secret ? { ...step, where: { all: [] } as unknown as RowRule } : step;
    }
    if (step.tool === "dissolve") {
      const by = step.by.map((field) => nameOf(field).shown);
      // All of them read the fields as they were before this step.
      const before = new Map(step.stats?.map(({ field }) => [field, field && nameOf(field)]));
      const stats = step.stats?.map((item) =>
        stat(item, (field) => before.get(field) as Name, sourceHidden),
      );
      return { ...step, by, ...(stats && { stats }) };
    }
    const layer = hidden.get(step.layer);
    if (step.tool !== "join") {
      if (layer === undefined) return step;
      const { where: _, ...rest } = step;
      return { ...rest, layer };
    }
    const secret = layer !== undefined;
    const take = step.take?.map(({ field, as }) => {
      const shown = add(as, field, secret);
      return { field: secret ? shown : field, as: shown };
    });
    const stats = step.stats?.map((item) => {
      const shown = add(item.as, item.field, secret);
      return {
        ...item,
        as: shown,
        ...(secret && item.field !== undefined ? { field: shown } : {}),
      };
    });
    const { where, ...rest } = step;
    return {
      ...rest,
      ...(layer === undefined ? where && { where } : { layer }),
      ...(take && { take }),
      ...(stats && { stats }),
    };
  });
  return { ...recipe, source: hidden.get(recipe.source) ?? recipe.source, steps };
}
