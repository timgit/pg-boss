import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { BacklogPlaceholder, BacklogPreview } from "~/components/queue-backlog";
import type { QueueStatsPoint } from "~/lib/types";

vi.mock("~pro", () => ({ default: { nav: [], slots: {} } }));
// uPlot draws on a canvas, which jsdom lacks. The chart's own tests are its library's.
vi.mock("~/components/ui/uplot-chart", () => ({
  UplotChart: ({ xRange }: { xRange?: [number, number] }) => <div data-testid="chart" data-range={xRange?.join("-")} />,
}));
vi.mock("~/components/ui/use-chart-frame", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/ui/use-chart-frame")>()),
  useCssColors: (vars: Record<string, string>) => Object.fromEntries(Object.keys(vars).map((k) => [k, "#000000"])),
  // jsdom has no ResizeObserver to measure with.
  useElementWidth: () => [{ current: null }, 600],
}));

const until = 1_800_000_000;
const point = (minutesAgo: number, ready: number): QueueStatsPoint => ({
  capturedOn: until - minutesAgo * 60,
  deferredCount: 2,
  queuedCount: ready + 3,
  readyCount: ready,
  activeCount: 1,
  failedCount: 0,
  totalCount: ready + 10,
});

const inRouter = (node: React.ReactNode) => render(<MemoryRouter>{node}</MemoryRouter>);

describe("BacklogPreview", () => {
  it("names its hour and links the metrics page", () => {
    inRouter(<BacklogPreview name="payments" history={[point(2, 5), point(1, 7)]} until={until} />);

    expect(screen.getByText("Backlog")).toBeInTheDocument();
    expect(screen.getByText("Last hour")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View metrics" })).toHaveAttribute("href", "/queues/payments/metrics");
  });

  it("draws the last hour whatever the points cover, and the chart opens the Waiting chart", () => {
    inRouter(<BacklogPreview name="payments" history={[point(2, 5), point(1, 7)]} until={until} />);

    const chart = screen.getByTestId("chart");
    expect(chart).toHaveAttribute("data-range", `${until - 3600}-${until}`);
    expect(chart.closest("a")).toHaveAttribute("href", "/queues/payments/metrics#waiting");
  });

  it("shows each series' latest count in its legend", () => {
    inRouter(<BacklogPreview name="payments" history={[point(2, 5), point(1, 7)]} until={until} />);

    expect(screen.getByText("Ready").nextSibling).toHaveTextContent("7");
    expect(screen.getByText("Queued").nextSibling).toHaveTextContent("10");
  });

  it("says so when the hour recorded nothing", () => {
    inRouter(<BacklogPreview name="payments" history={[]} until={until} />);

    expect(screen.getByText("Nothing recorded in the last hour.")).toBeInTheDocument();
    expect(screen.queryByTestId("chart")).toBeNull();
  });
});

describe("BacklogPlaceholder", () => {
  it("draws no chart, says how to record stats, and leaves View metrics unlinked", () => {
    inRouter(<BacklogPlaceholder name="payments" />);

    expect(screen.getByText("Backlog")).toBeInTheDocument();
    expect(screen.queryByTestId("chart")).toBeNull();
    expect(screen.getByRole("note")).toHaveTextContent("The Backlog chart needs queue stats. Construct pg-boss with persistQueueStats: true to record them.");
    expect(screen.getByRole("link", { name: "persistQueueStats: true" })).toHaveAttribute("href", "https://pgboss.io/api/constructor#persistqueuestats");
    expect(screen.getByText("View metrics")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "View metrics" })).toBeNull();
  });
});
