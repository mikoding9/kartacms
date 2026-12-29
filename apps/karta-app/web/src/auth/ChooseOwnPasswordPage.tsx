/**
 * What someone sees after signing in with a temporary password (D-259), in
 * place of every page of the panel: they choose their own, or sign out. The
 * server refuses everything else meanwhile, so nothing of the panel is loaded.
 */
import { useState } from "react";
import { useSWRConfig } from "swr";
import { ChangePasswordForm } from "../account/ChangePasswordForm.tsx";
import type { CurrentUser } from "../api/types.ts";
import { Alert, Button } from "../ui/index.tsx";
import { AuthLayout } from "./AuthLayout.tsx";
import { SESSION_KEY, useSession } from "./session.ts";

export function ChooseOwnPasswordPage({ user }: { user: CurrentUser }) {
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
          The password you were given is temporary. Choose one that only you know. Then you can go
          on.
        </p>
        {error && <Alert>{error}</Alert>}
        <ChangePasswordForm
          email={user.email}
          currentLabel="The password you were given"
          submitLabel="Set password"
          onFailed={setError}
          // The page the person asked for takes this one's place: the address never changed.
          onChanged={async () => {
            setError(null);
            await mutate(SESSION_KEY);
          }}
        />
      </div>
    </AuthLayout>
  );
}
