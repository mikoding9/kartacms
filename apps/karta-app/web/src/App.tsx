import useSWR from "swr";

const fetchJson = (url: string) => fetch(url).then((res) => res.json() as Promise<unknown>);

/** Placeholder shell; the real admin panel starts in Milestone 1 step 9. */
export function App() {
  const { data, error } = useSWR("/api/health", fetchJson);
  const status = error ? "unreachable" : data ? "reachable" : "checking…";

  return (
    <main className="mx-auto max-w-xl p-8 font-sans">
      <h1 className="text-2xl font-semibold">kartaCMS</h1>
      <p className="mt-2 text-sm text-gray-600">API: {status}</p>
    </main>
  );
}
