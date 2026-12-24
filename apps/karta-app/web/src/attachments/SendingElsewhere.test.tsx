import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { stubFetch } from "../test/utils.tsx";
import { SendingElsewhere } from "./SendingElsewhere.tsx";
import { createSendQueue } from "./sendQueue.ts";
import { photoFile } from "./testing.ts";

afterEach(() => vi.unstubAllGlobals());

it("doesn't lead to a feature whose number may be another's since a replace", async () => {
  const refused = (error: string) => ({ status: 409, body: { error, message: "No." } });
  stubFetch({
    "POST /api/layers/l1/items/7/attachments": refused("data_replaced"),
    "POST /api/layers/l1/items/8/attachments": refused("too_many"),
  });
  const queue = createSendQueue({ layerId: "l1", onSent: () => {} });
  render(<SendingElsewhere queue={queue} shown={null} onShow={() => {}} />);
  act(() => {
    queue.add({ id: 7, data: "old" }, [{ file: photoFile("a.jpg"), problem: null }]);
    queue.add({ id: 8, data: "new" }, [{ file: photoFile("b.jpg"), problem: null }]);
  });
  expect(await screen.findByText(/feature 7, as the layer's data was replaced/)).toBeVisible();
  expect(await screen.findByRole("button", { name: "Show feature 8" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Show feature 7" })).toBeNull();
});
