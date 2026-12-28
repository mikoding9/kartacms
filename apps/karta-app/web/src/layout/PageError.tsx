import { Component, type ReactNode } from "react";
import { useLocation } from "wouter";
import { Button } from "../ui/index.tsx";

interface Props {
  /** Where the panel is: another page gets a new try. */
  location: string;
  children: ReactNode;
}

/**
 * Catches what a page throws while it is drawn, which otherwise empties the whole
 * window. The usual cause is an update of Karta: a tab opened before it asks for
 * files that are gone. It never reloads by itself, as another tab or form may hold
 * work that isn't saved.
 */
class Boundary extends Component<Props, { error: unknown; failed: boolean }> {
  override state = { error: undefined as unknown, failed: false };

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  override componentDidUpdate(previous: Props) {
    if (this.state.failed && previous.location !== this.props.location) {
      this.setState({ error: undefined, failed: false });
    }
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    const { error } = this.state;
    return (
      <div role="alert" className="mx-auto max-w-md px-4 py-16 text-center text-sm">
        <h1 className="text-xl font-semibold text-neutral-900">This page could not be shown</h1>
        <p className="mt-2 text-neutral-600">
          Karta may have been updated since you opened it. Reload the page to try again. Changes on
          this page that were not saved are lost.
        </p>
        <Button variant="primary" className="mt-4" onClick={() => window.location.reload()}>
          Reload
        </Button>
        {error instanceof Error && error.message && (
          <p className="mt-6 text-xs break-words text-neutral-500">Details: {error.message}</p>
        )}
      </div>
    );
  }
}

export function PageError({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <Boundary location={location}>{children}</Boundary>;
}
