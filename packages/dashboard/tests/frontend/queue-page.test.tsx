import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter, useRouteLoaderData } from "react-router";
import { QueueConfig, QueueCounts, QueuePageHeader, QueueUpkeep } from "~/components/queue-page";
import type { QueuePageData } from "~/lib/queue-page.server";
import type { QueueResult } from "~/lib/types";

// The dashboard's page, whatever the build: a Pro build mounts its overlay at `~pro`.
vi.mock("~pro", () => ({ default: { nav: [], slots: {} } }));

// A line whose text matches, though its numbers are elements of their own.
const line = (re: RegExp) => (_: string, el: Element | null) =>
  Boolean(el && re.test(el.textContent ?? "") && ![...el.children].some((c) => re.test(c.textContent ?? "")));

// 22 queued: none ready, 15 deferred and 7 blocked, over a warning size of 5.
const queue = {
  name: "payments",
  policy: "standard",
  partition: false,
  deadLetter: "dead-letters",
  warningQueueSize: 5,
  retryLimit: 2,
  retryDelay: 60,
  retryBackoff: false,
  expireInSeconds: 900,
  retentionSeconds: 1_209_600,
  deleteAfterSeconds: 604_800,
  queuedCount: 22,
  deferredCount: 15,
  blockedCount: 7,
  readyCount: 0,
  activeCount: 0,
  failedCount: 0,
  totalCount: 22,
  readyHistory: null,
  createdOn: new Date(),
  updatedOn: new Date(),
  monitorOn: null,
  maintainOn: null,
} as unknown as QueueResult;

const inRouter = (node: React.ReactNode) => render(<MemoryRouter>{node}</MemoryRouter>);

describe("QueueCounts", () => {
  it("leads with ready, active, failed and total, with queued and deferred as Ready's lines", () => {
    inRouter(<QueueCounts queue={queue} />);

    const counts = screen.getByRole("region", { name: "Counts" });
    expect(within(counts).getAllByRole("link").map((a) => a.textContent?.match(/^[A-Za-z ]+/)?.[0])).toEqual(["Ready", "Active", "Failed", "Total Jobs"]);
    expect(screen.getByText(line(/^of 22 queued, over its warning size of 5$/))).toBeInTheDocument();
    expect(screen.getByText(line(/^15 deferred for later · 7 blocked$/))).toBeInTheDocument();
    expect(screen.getByText("stored in this queue")).toBeInTheDocument();
  });

  it("says nothing of the warning size while the queue is under it", () => {
    inRouter(<QueueCounts queue={{ ...queue, queuedCount: 3, deferredCount: 0, blockedCount: 0, readyCount: 3 }} />);

    expect(screen.getByText(line(/^of 3 queued$/))).toBeInTheDocument();
    expect(screen.getByText("none deferred")).toBeInTheDocument();
  });
});

describe("QueueConfig", () => {
  it("lists only the settings the queue has", () => {
    inRouter(<QueueConfig queue={{ ...queue, deadLetter: undefined, warningQueueSize: 0, retryLimit: 0 }} />);

    expect(screen.getByText("Policy")).toBeInTheDocument();
    expect(screen.getByText("15 min")).toBeInTheDocument();
    expect(screen.queryByText("Dead letter queue")).not.toBeInTheDocument();
    expect(screen.queryByText("Warning size")).not.toBeInTheDocument();
    expect(screen.queryByText("Retries")).not.toBeInTheDocument();
    expect(screen.queryByText("Not set")).not.toBeInTheDocument();
  });

  it("says how a queue retries, and links its dead letter queue and subscriptions", () => {
    inRouter(<QueueConfig queue={{ ...queue, retryBackoff: true, retryDelayMax: 600 }} subscribedEvents={2} />);

    expect(screen.getByText("2, every 1 min, backing off to 10 min")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "dead-letters" })).toHaveAttribute("href", "/queues/dead-letters");
    expect(screen.getByRole("link", { name: "2 events" })).toHaveAttribute("href", "/subscriptions?queue=payments");
  });
});

describe("QueuePageHeader", () => {
  const header = (paused: boolean, isDeadLetter: boolean) =>
    inRouter(<QueuePageHeader data={{ queue: { ...queue, paused }, isDeadLetter } as unknown as QueuePageData} />);

  afterEach(() => {
    vi.mocked(useRouteLoaderData).mockReset();
  });

  it("marks a paused queue beside its name, with the dead letter badge when it is one", () => {
    header(true, true);
    const heading = screen.getByRole("heading", { name: "Queue: payments" }).parentElement!;
    expect(within(heading).getByText("Paused")).toBeInTheDocument();
    expect(within(heading).getByText("Dead letter queue")).toBeInTheDocument();
  });

  it("marks nothing on a running queue", () => {
    header(false, false);
    expect(screen.queryByText("Paused")).toBeNull();
  });

  it("puts Pause queue first, View metrics next and Send job last", () => {
    header(false, false);
    const actions = screen.getByRole("link", { name: "Send job" }).parentElement!;
    expect([...actions.children].map((el) => el.textContent)).toEqual(["Pause queue", "View metrics", "Send job"]);
  });

  it("leaves only View metrics in read-only mode", () => {
    vi.mocked(useRouteLoaderData).mockReturnValue({ readOnly: true });
    header(false, false);
    const actions = screen.getByRole("link", { name: "View metrics" }).parentElement!;
    expect([...actions.children].map((el) => el.textContent)).toEqual(["View metrics"]);
  });
});

describe("QueueUpkeep", () => {
  it("says when the queue was paused, and leaves the row out while it runs", () => {
    const { unmount } = inRouter(<QueueUpkeep queue={{ ...queue, paused: true, pausedOn: new Date("2026-11-25T12:00:00Z") }} />);
    expect(screen.getByText("Paused")).toBeInTheDocument();
    unmount();

    inRouter(<QueueUpkeep queue={{ ...queue, paused: false, pausedOn: null }} />);
    expect(screen.queryByText("Paused")).toBeNull();
  });
});
