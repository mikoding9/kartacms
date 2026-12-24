/** Plain messages for what the server refuses when someone changes a layer (D-169, D-170). */
import { ApiError } from "../api/client.ts";

export const ROW_RULE_ADMIN_ONLY =
  "This would remove a team's row rule on the layer, and only an admin can do that. Ask an admin.";

const MESSAGES: Record<string, string> = {
  row_rule_admin_only: ROW_RULE_ADMIN_ONLY,
  manage_required: "None of your teams manages this layer any more. Reload the page.",
  make_public_required:
    "None of your teams that manage this layer may make layers public or private. Ask an admin.",
  not_uploaded: "This layer wasn't made from an upload, so only an admin can delete it.",
  layer_published:
    "A field of a published layer can't be renamed. Switch the layer to live or cached first, and publish it again afterwards.",
  import_active:
    "Photos are being added to this layer from a zip. Wait until that is done, or stop it under Photos and files.",
  layer_scheduled:
    "This layer reloads its data on a schedule, which would undo the change. Turn the schedule off first.",
  field_not_found: "That field is not there any more. Reload the page.",
};

/** Why other people's maps keep a publisher from deleting a layer; `count` when it is known. */
export function inUseText(count: unknown): string {
  const maps =
    typeof count !== "number"
      ? "Someone else's map uses"
      : count === 1
        ? "1 map of someone else uses"
        : `${count} maps of other people use`;
  return `${maps} this layer, so only an admin can delete it.`;
}

/** The message for a code this panel knows better than the server; undefined for the rest. */
export function layerRefusal(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  return error.code === "layer_in_use" ? inUseText(error.details.otherMaps) : MESSAGES[error.code];
}

export const layerMessage = (error: unknown): string =>
  layerRefusal(error) ??
  (error instanceof ApiError ? error.message : "Something went wrong. Try again.");
