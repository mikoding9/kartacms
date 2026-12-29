import type { ReactNode } from "react";
import { createContext, useContext, useEffect, useRef } from "react";
import { Redirect, useLocation, useSearch } from "wouter";
import { CHANGE_PASSWORD_PATH, onUnauthorized } from "../api/client.ts";
import type { CurrentUser } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { Alert, Button, Spinner } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { ChooseOwnPasswordPage } from "./ChooseOwnPasswordPage.tsx";
import { loginPath, useSession } from "./session.ts";

const CurrentUserContext = createContext<CurrentUser | null>(null);

/** Provides a signed-in user without RequireSession, e.g. in tests of other screens. */
export function CurrentUserProvider({
  user,
  children,
}: {
  user: CurrentUser;
  children: ReactNode;
}) {
  return <CurrentUserContext.Provider value={user}>{children}</CurrentUserContext.Provider>;
}

/** The signed-in user. Only for components rendered inside RequireSession. */
export function useCurrentUser(): CurrentUser {
  const user = useContext(CurrentUserContext);
  if (!user) throw new Error("useCurrentUser() must be used inside <RequireSession>");
  return user;
}

/**
 * Renders its children only for a signed-in user; otherwise sends the browser to
 * /login?next=<here>. Someone whose password is temporary gets the page to choose
 * their own in place of the children, whatever the address (D-259). While mounted, any /api call answering 401 ends the session.
 */
export function RequireSession({ children }: { children: ReactNode }) {
  const { user, error, isLoading, endSession, retry } = useSession();
  const [location] = useLocation();
  const search = useSearch();

  const here = useRef({ location, search });
  here.current = { location, search };
  useEffect(
    () =>
      onUnauthorized((path) => {
        const { location, search } = here.current;
        // Their password was changed elsewhere, which signed this browser out (D-259).
        const notice = path === CHANGE_PASSWORD_PATH ? "password-changed" : undefined;
        endSession(loginPath(location, search, notice));
      }),
    [endSession],
  );

  // Said on the page they land on, once its toaster is there: effects of children run first.
  const chosen = useRef(false);
  const theirs = user != null && !user.mustChangePassword;
  useEffect(() => {
    if (!theirs || !chosen.current) return;
    chosen.current = false;
    toast.success("Password changed.");
  }, [theirs]);

  // In place of the page, at its address: they land there once the password is theirs (D-259).
  if (user?.mustChangePassword) {
    return (
      <ChooseOwnPasswordPage
        user={user}
        onChosen={() => {
          chosen.current = true;
        }}
      />
    );
  }
  if (user) return <CurrentUserProvider user={user}>{children}</CurrentUserProvider>;
  if (user === null) return <Redirect to={loginPath(location, search)} replace />;
  if (error && !isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-neutral-50 p-6">
        <div className="flex w-full max-w-sm flex-col gap-3">
          <Alert title={`${APP_NAME} cannot be reached`}>{error.message}</Alert>
          <Button onClick={retry}>Try again</Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-screen items-center justify-center bg-neutral-50">
      <Spinner className="size-6 text-neutral-400" label="Loading" />
    </div>
  );
}
