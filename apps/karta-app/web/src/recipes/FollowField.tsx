import { APP_NAME } from "../brand/name.ts";
import { Checkbox } from "../ui/index.tsx";

/** "Make it again when a source changes", with what a change is. */
export function FollowField({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Checkbox
      label="Make it again when a source changes"
      description={`At most once every 10 minutes. Changes made to a table outside ${APP_NAME} aren't seen until that layer is refreshed.`}
      checked={checked}
      onCheckedChange={onChange}
    />
  );
}
