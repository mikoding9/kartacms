/** Where the panel offers the sample data (D-219), and says how it is. */
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import { canAddData } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { Card } from "../dashboard/Card.tsx";
import { type MapList, mapsKey } from "../maps/list.ts";
import { Button, ButtonLink, ProgressBar } from "../ui/index.tsx";
import {
  sampleMapHref,
  useRefreshLists,
  useSample,
  useSampleDialog,
  useSampleReady,
} from "./sample.ts";

/** What an empty page asks for, and beside it the sample data. */
export function WithSample({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {children}
      <TrySampleButton />
    </div>
  );
}

/** Nothing once the data is there. */
function TrySampleButton() {
  const user = useCurrentUser();
  const { sample } = useSample(canAddData(user));
  const refreshLists = useRefreshLists();
  const show = useSampleDialog((state) => state.show);
  // The page is empty no longer, also when the dialog was closed meanwhile.
  useSampleReady(sample, () => void refreshLists());
  if (sample === undefined || sample?.state === "ready" || sample?.state === "removing") {
    return null;
  }
  return (
    <Button onClick={() => show("load")}>
      {sample?.state === "loading" ? "Loading the sample data…" : "Try it with sample data"}
    </Button>
  );
}

const OWN_MAP_KEY = mapsKey({ owner: "me", limit: 1 });

/**
 * On the dashboard: the offer while the person has no map of their own, then how the
 * loading goes, and the way back for as long as there is something to remove.
 */
export function SampleCard() {
  const user = useCurrentUser();
  const { sample } = useSample();
  const refreshLists = useRefreshLists();
  const show = useSampleDialog((state) => state.show);
  // Whether the person has a map of their own: one is enough to know (D-226).
  const { data } = useSWR<MapList, ApiError>(OWN_MAP_KEY);
  useSampleReady(sample, () => void refreshLists());
  if (sample === undefined) return null;

  if (sample === null) {
    if (!canAddData(user) || !data || data.maps.length > 0) {
      return null;
    }
    return (
      <SampleBox
        text="See what a finished map is made of. You get a map of earthquakes with two layers, to look at and to change. One click removes it all."
        actions={
          <Button variant="primary" onClick={() => show("load")}>
            Try it with sample data
          </Button>
        }
      />
    );
  }
  switch (sample.state) {
    case "loading":
      return (
        <SampleBox
          text="The sample data is loading. The map is on the Maps page when it is ready."
          actions={<Button onClick={() => show("remove")}>Stop and remove</Button>}
        >
          <ProgressBar value={sample.progress} label="Loading the sample data" className="mt-3" />
        </SampleBox>
      );
    case "failed":
      return (
        <SampleBox
          text="The sample data could not be loaded."
          actions={
            <>
              <Button onClick={() => show("remove")}>Remove</Button>
              <Button variant="primary" onClick={() => show("load")}>
                See why
              </Button>
            </>
          }
        />
      );
    case "ready":
      return (
        <SampleBox
          text={
            sample.map
              ? "The sample map is yours to take apart. Remove it with its layers when you are done."
              : "The sample map is gone. You can remove the rest of the sample data too."
          }
          actions={
            <>
              <Button onClick={() => show("remove")}>Remove the sample data</Button>
              {sample.map && (
                <ButtonLink variant="primary" href={sampleMapHref(sample.map)}>
                  Open the map
                </ButtonLink>
              )}
            </>
          }
        />
      );
    case "removing":
      // What other maps use stays for now, and needs nothing from the person.
      if (sample.kept) return null;
      return (
        <SampleBox
          text="A part of the sample data is still here."
          actions={<Button onClick={() => show("remove")}>Remove the rest</Button>}
        />
      );
  }
}

function SampleBox({
  text,
  actions,
  children,
}: {
  text: string;
  actions: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <Card title="Sample data" className="lg:col-span-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-neutral-600">{text}</p>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>
      {children}
    </Card>
  );
}
