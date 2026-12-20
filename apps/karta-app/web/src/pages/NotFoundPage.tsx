import { Link } from "wouter";

export function NotFoundPage() {
  return (
    <div className="mx-auto max-w-md py-16 text-center">
      <p className="text-sm font-medium text-blue-600">404</p>
      <h1 className="mt-1 text-xl font-semibold text-gray-900">Page not found</h1>
      <p className="mt-2 text-sm text-gray-600">This page does not exist, or it has moved.</p>
      <Link
        href="/"
        className="mt-4 inline-block text-sm font-medium text-blue-600 hover:underline"
      >
        Go to Maps
      </Link>
    </div>
  );
}
