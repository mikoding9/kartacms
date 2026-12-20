import { LuPlus } from "react-icons/lu";
import { Link } from "wouter";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { EmptyState, PageHeader } from "../ui/index.tsx";

/** Home screen. Maps arrive in a later milestone; until then it points to adding a layer. */
export function MapsHomePage() {
  const user = useCurrentUser();
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="Maps" />
      <EmptyState
        title="No maps yet"
        action={
          user.isAdmin ? (
            <Link
              href="/layers/new"
              className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
            >
              <LuPlus className="size-4" aria-hidden />
              Add a layer
            </Link>
          ) : undefined
        }
      >
        <p>
          Maps arrange your layers for sharing. They come in a later version of kartaCMS; you start
          by adding a layer.
        </p>
        {!user.isAdmin && (
          <p className="mt-2">Adding layers needs an administrator. Ask one to add the first.</p>
        )}
      </EmptyState>
    </div>
  );
}
