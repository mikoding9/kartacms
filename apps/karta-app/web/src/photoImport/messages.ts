/** What the server refuses about an import, for people (D-190). */
import { ApiError } from "../api/client.ts";
import { layerMessage } from "../layers/messages.ts";
import { StorageError } from "../uploads/uploadFile.ts";

const MESSAGES: Record<string, string> = {
  import_active: "Another import of this layer isn't over yet.",
  data_replaced:
    "The layer's data was replaced in the meantime. Reload the page, then send the zip again.",
  attachments_off: "Photos and files were turned off for this layer.",
  undo_expired: "An import can be undone for 30 days, and those are over.",
  whole_layer_required:
    "You may edit only some of this layer's features, and an import can change all of them. Ask an admin.",
};

export const importMessage = (error: unknown): string =>
  error instanceof StorageError
    ? error.message
    : ((error instanceof ApiError ? MESSAGES[error.code] : undefined) ?? layerMessage(error));
