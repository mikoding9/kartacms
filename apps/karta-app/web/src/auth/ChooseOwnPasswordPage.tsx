/**
 * What someone sees after signing in with a temporary password (D-259), in
 * place of every page of the panel: they choose their own, or sign out. The
 * server refuses everything else meanwhile, so nothing of the panel is loaded.
 */
import { useState } from "react";
import { useSWRConfig } from "swr";
import { ChangePasswordForm } from "../account/ChangePasswordForm.tsx";
import type { CurrentUser } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert, Button } from "../ui/index.tsx";
import { AuthLayout } from "./AuthLayout.tsx";
import { SESSION_KEY, useSession } from "./session.ts";

export function ChooseOwnPasswordPage({
  user,
  onChosen,
}: {
  user: CurrentUser;
  /** Before the panel takes this page's place, which then confirms the change. */
  onChosen?: () => void;
}) {
  const { mutate } = useSWRConfig();
  const { signOut } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const leave = async () => {
    setSigningOut(true);
    setError(null);
    try {
      await signOut();
    } catch {
      setError("Signing out failed. Try again.");
      setSigningOut(false);
    }
  };

  return (
    <AuthLayout
      title="Choose your own password"
      catalogueLink={false}
      footer={
        <div className="mt-4 flex flex-col items-center gap-1 text-xs text-neutral-500">
          <p>Signed in as {user.email}.</p>
          <Button busy={signingOut} onClick={leave}>
            Sign out
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-sm text-neutral-700">
          The password you were given is temporary. Choose one that only you know. Then {APP_NAME}{" "}
          opens.
        </p>
        {error && <Alert>{error}</Alert>}
        <ChangePasswordForm
          email={user.email}
          autoFocus
          currentLabel="The password you were given"
          missingCurrent="Enter the password you were given."
          wrongCurrent="That is not the password you were given."
          submitLabel="Set password"
          note="You stay signed in here; other devices are signed out."
          onFailed={setError}
          // The page the person asked for takes this one's place: the address never changed.
          onChanged={async () => {
            setError(null);
            onChosen?.();
            await mutate(SESSION_KEY);
          }}
        />
      </div>
    </AuthLayout>
  );
}
