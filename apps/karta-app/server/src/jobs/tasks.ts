/** How each task runs (packages/schemas/jobs/tasks.json), with the operator's settings on top. */
import { TASKS, type TaskName, type TaskSettings } from "@karta/job-types/tasks";

export type { TaskName } from "@karta/job-types/tasks";
export type Tasks = Readonly<Record<TaskName, TaskSettings>>;

/** `settings` by their names, e.g. KARTA_USER_LOAD_CONCURRENCY; config.ts has checked them. */
export function tasksWith(settings: Record<string, unknown>): Tasks {
  const numberOf = (name: string | undefined): number | undefined => {
    const value = name === undefined ? undefined : settings[name];
    return typeof value === "number" ? value : undefined;
  };
  const applied = Object.entries(TASKS).map(([name, task]) => {
    const size = numberOf(task.budgetSetting) ?? task.budgetSize;
    const given = numberOf(task.timeoutSetting);
    const unit = task.timeoutSetting?.endsWith("_MS") ? 1000 : 1;
    const seconds = given === undefined ? task.timeoutSeconds : Math.ceil(given / unit);
    return [
      name,
      {
        ...task,
        ...(size === undefined ? {} : { budgetSize: size }),
        timeoutSeconds: seconds + (task.timeoutExtraSeconds ?? 0),
      },
    ];
  });
  return Object.fromEntries(applied) as Tasks;
}

/** Replaces each `{name}`; undefined when a value is missing. */
export function fillIn(
  template: string | undefined,
  values: Record<string, unknown>,
): string | undefined {
  if (template === undefined) return undefined;
  let complete = true;
  const filled = template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = values[name];
    if (typeof value !== "string" || value === "") complete = false;
    return String(value);
  });
  return complete ? filled : undefined;
}
