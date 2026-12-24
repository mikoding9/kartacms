/** What the server refuses about an import, for people (D-190). */
import { ApiError } from "../api/client.ts";
import { layerMessage } from "../layers/messages.ts";
import { StorageError } from "../uploads/uploadFile.ts";

const MESSAGES: Record<string, string> = {
  import_active: "Another import of this layer isn't over yet.",
  data_replaced:
    "The layer's data was replaced in the meantime. Reload the page, then send the zip again.",
  attachments_off: "Photos and files were turned off for this layer.",
  import_not_found: "This import is not there any more.",
  import_not_ready: "This import has moved on in the meantime.",
  field_not_found: "That field is not there any more. Choose another one.",
  invalid_field: "Files can only be matched with a text or whole-number field. Choose another one.",
  no_field:
    "This layer has no text or whole-number field to match the files with. Add one, such as a code, and fill it in.",
  query_timed_out: "Comparing the file names with the layer took too long. Try again in a moment.",
  replace_active: "The layer's data is being replaced. Add the photos once that is done.",
  upload_for_photos: "This zip is for photos of a layer, and can't be loaded as data.",
  undo_expired: "An import can be undone for 30 days, and those are over.",
  whole_layer_required:
    "You may edit only some of this layer's features, and an import can change all of them. Ask an admin.",
};

export const importMessage = (error: unknown): string =>
  error instanceof StorageError
    ? error.message
    : ((error instanceof ApiError ? MESSAGES[error.code] : undefined) ?? layerMessage(error));
