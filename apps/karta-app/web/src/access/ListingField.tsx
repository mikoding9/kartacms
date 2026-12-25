/**
 * Whether something public is in the catalogue (D-208): an admin's switch, and for
 * others what it means now. What isn't listed opens by its link alone.
 */
import { useState } from "react";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Alert, Checkbox, Saving } from "../ui/index.tsx";
import { toMessage } from "./keys.tsx";

export function ListingField({
  what,
  listed,
  canAdminister,
  onChange,
}: {
  what: "map" | "layer";
  listed: boolean;
  canAdminister: boolean;
  /** Saves it; what it throws is shown. */
  onChange: (listed: boolean) => Promise<unknown>;
}) {
  const { listsAll } = useCurrentUser();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (listsAll) {
    return (
      <p className="text-xs text-neutral-600">
        The public catalogue lists everything public, this {what} too.
        {canAdminister && " Change that in Settings › Catalogue."}
      </p>
    );
  }
  if (!canAdminister) {
    return (
      <p className="text-xs text-neutral-600">
        {listed
          ? `This ${what} is listed in the public catalogue, while there is one.`
          : `This ${what} isn't listed in the public catalogue or shown to search engines. An admin can list it.`}
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <Checkbox
        checked={listed}
        disabled={busy}
        onCheckedChange={async (next) => {
          setBusy(true);
          setError(null);
          try {
            await onChange(next);
          } catch (caught) {
            setError(toMessage(caught));
          } finally {
            setBusy(false);
          }
        }}
        label="List it in the public catalogue"
        description="Also open to search engines, while the catalogue is on. Otherwise people need the link."
      />
      <Saving show={busy} />
      {error && <Alert>{error}</Alert>}
    </div>
  );
}
