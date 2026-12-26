/** The two dialogs of the sample data (D-219): loading it, and removing it again. */
import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { useLocation } from "wouter";
import { type ApiError, api, NO_DATA } from "../api/client.ts";
import type { KartaMap } from "../api/types.ts";
import { canAddData, NEEDS_TEAM } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { Alert, Button, ConfirmDialog, ProgressBar, Spinner } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { askToLeave } from "../ui/useUnsavedChangesGuard.tsx";
import { TeamField, type TeamOptions, useTeamChoice, WithTeams } from "../uploads/TeamField.tsx";
import {
  REMOVAL_KEY,
  SAMPLE_KEY,
  type Sample,
  type SampleRemoval,
  sampleMapHref,
  useRefreshLists,
  useSample,
  useSampleDialog,
  useSampleReady,
} from "./sample.ts";

export function SampleDialogs() {
  const { open, close } = useSampleDialog();
  // The shell outlives a person: the next one to sign in starts without a dialog.
  useEffect(() => close, [close]);
  return (
    <>
      <LoadDialog open={open === "load"} onClose={close} />
      <RemoveDialog open={open === "remove"} onClose={close} />
    </>
  );
}

function LoadDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 max-h-[calc(100dvh-2rem)] w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">
            Try it with sample data
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-neutral-600">
            You get a finished map of earthquakes, with two layers. Only you see the map. You can
            remove it all with one click.
          </Dialog.Description>
          <div className="mt-4">
            <LoadBody onClose={onClose} />
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Buttons({ children }: { children: React.ReactNode }) {
  return <div className="mt-5 flex justify-end gap-2">{children}</div>;
}

const closeButton = (label = "Close") => (
  <Dialog.Close render={<Button variant="secondary" />}>{label}</Dialog.Close>
);

function LoadBody({ onClose }: { onClose: () => void }) {
  const user = useCurrentUser();
  const [, navigate] = useLocation();
  const { sample, error, mutate } = useSample();
  const show = useSampleDialog((state) => state.show);
  const refreshLists = useRefreshLists();
  const [again, setAgain] = useState(false);
  /** One click loads it once: not again when it is removed elsewhere meanwhile. */
  const [begun, setBegun] = useState(false);

  const openMap = (map: { id: string }) => {
    onClose();
    const to = sampleMapHref(map);
    askToLeave(() => navigate(to), to);
  };
  useSampleReady(sample, (ready) => {
    void refreshLists();
    if (ready.map) openMap(ready.map);
  });

  if (sample === undefined) {
    return error ? (
      <>
        <Alert title="This could not be loaded">{error.message}</Alert>
        <Buttons>{closeButton()}</Buttons>
      </>
    ) : (
      <div className="flex justify-center py-4">
        <Spinner label="Loading" />
      </div>
    );
  }
  if (sample === null || (sample.state === "failed" && again)) {
    if (!canAddData(user)) {
      return (
        <>
          <Alert tone="info">{NEEDS_TEAM}</Alert>
          <Buttons>{closeButton()}</Buttons>
        </>
      );
    }
    return (
      <WithTeams>
        {(options) => (
          <Start
            options={options}
            byItself={!begun || again}
            onStarted={(started) => {
              setBegun(true);
              setAgain(false);
              void mutate({ sample: started }, { revalidate: false });
              void refreshLists();
            }}
            onExists={() => void mutate()}
          />
        )}
      </WithTeams>
    );
  }
  if (sample.state === "loading") {
    return (
      <>
        <ProgressBar value={sample.progress} label="Loading the sample data" />
        <p role="status" className="mt-2 text-sm text-neutral-600">
          {sample.progress < 1
            ? "Loading the data. The map opens when it is ready."
            : "Making the map. It opens when it is ready."}
        </p>
        <Buttons>{closeButton("Go on in the background")}</Buttons>
      </>
    );
  }
  if (sample.state === "failed") {
    return (
      <>
        <Alert title="The sample data could not be loaded">{sample.error}</Alert>
        <Buttons>
          {closeButton()}
          <Button variant="primary" onClick={() => setAgain(true)}>
            Try again
          </Button>
        </Buttons>
      </>
    );
  }
  const { map } = sample;
  return (
    <>
      <p className="text-sm text-neutral-600">
        {sample.kept
          ? "Your maps still use a part of the sample data. Once they don't, you can remove it and load it again."
          : "You have the sample data already. Remove it to load it again."}
      </p>
      <Buttons>
        {closeButton()}
        {!sample.kept && <Button onClick={() => show("remove")}>Remove it</Button>}
        {map && (
          <Button variant="primary" onClick={() => openMap(map)}>
            Open the map
          </Button>
        )}
      </Buttons>
    </>
  );
}

function Start({
  options,
  byItself,
  onStarted,
  onExists,
}: {
  options: TeamOptions;
  /** Starts at once, unless there is a team to choose. */
  byItself: boolean;
  onStarted: (sample: Sample) => void;
  onExists: () => void;
}) {
  const choice = useTeamChoice(options);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const choose = options.required ? options.teams.length > 1 : options.teams.length > 0;
  const asks = choose || !byItself;

  const start = async () => {
    if (!choice.check()) return;
    setBusy(true);
    setError(null);
    try {
      const { sample } = await api<{ sample: Sample }>(SAMPLE_KEY, {
        method: "POST",
        body: { teamId: choice.team?.id ?? null },
      });
      onStarted(sample);
    } catch (cause) {
      const refusal = cause as ApiError;
      // Another tab was quicker: show how far that one is.
      if (refusal.code === "sample_exists") onExists();
      else if (!choice.refuse(cause)) setError(refusal);
      setBusy(false);
    }
  };
  const begin = useRef(start);
  const begun = useRef(false);
  useEffect(() => {
    if (asks || begun.current) return;
    begun.current = true;
    void begin.current();
  }, [asks]);

  if (!asks && !error && !choice.field.error) {
    return (
      <div className="flex justify-center py-4">
        <Spinner label="Starting" />
      </div>
    );
  }
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void start();
      }}
    >
      {choose && <TeamField {...choice.field} what="the new layers" />}
      {!choose && choice.field.error && <Alert>{choice.field.error}</Alert>}
      {error && (
        <div className="mt-3">
          <Alert title="The sample data could not be loaded">{error.message}</Alert>
        </div>
      )}
      <Buttons>
        {closeButton("Cancel")}
        <Button type="submit" variant="primary" busy={busy}>
          {error ? "Try again" : "Load the sample data"}
        </Button>
      </Buttons>
    </form>
  );
}

/** "Cities", "Cities and Earthquakes". */
const listed = (names: string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const quoted = (items: { title: string }[]) => listed(items.map((item) => `“${item.title}”`));

function RemoveDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [path, navigate] = useLocation();
  const { sample, mutate } = useSample(open);
  const { data, error, isValidating, ...plan } = useSWR<{ removal: SampleRemoval }, ApiError>(
    open ? REMOVAL_KEY : null,
  );
  const refreshLists = useRefreshLists();
  const [busy, setBusy] = useState<"remove" | "copy" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // What an earlier look found may be old: a removal is agreed to as it is now.
  const removal = isValidating && busy === null ? undefined : data?.removal;
  useEffect(() => {
    if (!open) return;
    setFailure(null);
    setCopied(false);
  }, [open]);

  const goes = removal?.layers.filter((layer) => !layer.stays) ?? [];
  const nothing =
    removal !== undefined && !removal.map && goes.length === 0 && removal.layers.length > 0;

  const remove = async () => {
    if (!removal) return;
    setBusy("remove");
    setFailure(null);
    try {
      const { sample: left } = await api<{ sample: Sample | null }>(SAMPLE_KEY, {
        method: "DELETE",
      });
      const gone = [
        ...(removal.map ? [`/maps/${removal.map.id}`] : []),
        ...removal.layers
          .filter((layer) => !left?.layers.some((l) => l.id === layer.id))
          .map((layer) => `/layers/${layer.id}`),
      ];
      await mutate({ sample: left }, { revalidate: false });
      onClose();
      // Its page is no more.
      if (gone.some((page) => path === page || path.startsWith(`${page}/`))) navigate("/");
      void refreshLists();
      if (left) {
        toast.info(`The sample data is removed, but for ${quoted(left.layers)}.`);
      } else toast.success("The sample data is removed.");
    } catch (cause) {
      const refusal = cause as ApiError;
      if (refusal.code === "sample_not_found") {
        await mutate({ sample: null }, { revalidate: false });
        onClose();
      } else {
        setFailure(refusal.message);
        void mutate();
        void plan.mutate();
      }
      void refreshLists();
    } finally {
      setBusy(null);
    }
  };

  const copy = async (map: { id: string }) => {
    setBusy("copy");
    setFailure(null);
    try {
      const { map: made } = await api<{ map: KartaMap }>(`/api/maps/${map.id}/duplicate`, {
        method: "POST",
        body: {},
      });
      setCopied(true);
      toast.success(`“${made.title}” is yours to keep.`);
      void refreshLists();
      await plan.mutate();
    } catch (cause) {
      setFailure((cause as ApiError).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => !next && busy === null && onClose()}
      title="Remove the sample data?"
      confirmLabel="Remove"
      tone="danger"
      busy={busy === "remove"}
      confirmDisabled={!removal || removal.refused !== null || nothing || busy === "copy"}
      onConfirm={() => void remove()}
    >
      <div className="space-y-3">
        {removal ? (
          <RemovalText
            removal={removal}
            goes={goes}
            nothing={nothing}
            loading={sample?.state === "loading"}
            copying={busy === "copy"}
            copied={copied}
            onCopy={(map) => void copy(map)}
          />
        ) : error ? (
          <Alert title="This could not be loaded">{error.message || NO_DATA}</Alert>
        ) : (
          <div className="flex justify-center py-4">
            <Spinner label="Looking at what would go" />
          </div>
        )}
        {failure && <Alert>{failure}</Alert>}
      </div>
    </ConfirmDialog>
  );
}

function RemovalText({
  removal,
  goes,
  nothing,
  loading,
  copying,
  copied,
  onCopy,
}: {
  removal: SampleRemoval;
  goes: SampleRemoval["layers"];
  nothing: boolean;
  loading: boolean;
  copying: boolean;
  /** They have their copy. */
  copied: boolean;
  onCopy: (map: { id: string }) => void;
}) {
  const { map, layers, refused } = removal;
  const stay = layers.filter((layer) => layer.stays);
  if (refused) {
    return (
      <Alert tone="warning" title="You can't remove it now">
        {refused.message}
      </Alert>
    );
  }
  return (
    <>
      {nothing ? (
        <p>There is nothing to remove now.</p>
      ) : (
        <div>
          <p>This is deleted for good:</p>
          <ul aria-label="Goes" className="mt-1 list-disc pl-5">
            {map && <li>The map “{map.title}”</li>}
            {goes.map((layer) => (
              <li key={layer.id}>The layer “{layer.title}” with its data</li>
            ))}
            {stay.length === 0 && <li>The file they came from</li>}
          </ul>
        </div>
      )}
      {loading && !map && <p>It is still loading. That is stopped.</p>}
      {stay.length > 0 && (
        <div>
          <p>This stays, because other maps use it:</p>
          <ul aria-label="Stays" className="mt-1 list-disc pl-5">
            {stay.map((layer) => (
              <li key={layer.id}>
                The layer “{layer.title}”, on {usedOn(layer)}
              </li>
            ))}
            <li>The file {stay.length === 1 ? "it" : "they"} came from</li>
          </ul>
          <p className="mt-1">Once they don't use it any more, you can remove the rest here.</p>
        </div>
      )}
      {map?.public && <p>The map is public. Its address stops working for everyone.</p>}
      {map?.shared && !map.public && (
        <p>The map is shared. Those you shared it with can't open it any more.</p>
      )}
      {goes.some((layer) => layer.public) && (
        <p>
          {quoted(goes.filter((layer) => layer.public))} can be read by everyone. Programs that use{" "}
          {goes.filter((layer) => layer.public).length === 1 ? "it" : "them"} stop getting data.
        </p>
      )}
      {map && removal.changed && !copied && (
        <Alert tone="warning" title="You changed this map or its data" live={false}>
          <p>To go on with it in {APP_NAME}, keep a copy. A copy keeps the layers too.</p>
          <Button className="mt-2" busy={copying} onClick={() => onCopy(map)}>
            Keep a copy
          </Button>
        </Alert>
      )}
      {map && removal.unsaved && <p>The map has changes that aren't saved. They are lost.</p>}
    </>
  );
}

function usedOn({ usedBy, usedByOthers }: SampleRemoval["layers"][number]): string {
  const others = usedByOthers === 1 ? "someone else's map" : `${usedByOthers} maps of other people`;
  return listed([...usedBy.map((map) => `“${map.title}”`), ...(usedByOthers ? [others] : [])]);
}
