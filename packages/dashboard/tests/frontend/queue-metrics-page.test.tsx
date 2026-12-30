import { useEffect } from "react";
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useSearchParams } from "react-router";
import { QueueMetricsPage } from "~/components/queue-metrics-page";
import type { QueueMetricsData } from "~/lib/queue-metrics.server";
import type { PlotBox } from "~/components/ui/uplot-chart";

vi.mock("~pro", () => ({ default: { nav: [], slots: {} } }));
// uPlot draws on a canvas, which jsdom lacks. The stand-in reports a plot box as the chart does once drawn.
vi.mock("~/components/ui/uplot-chart", () => ({
  UplotChart: ({ xRange, onPlotBox, focus }: { xRange?: [number, number], onPlotBox?: (box: PlotBox) => void, focus?: number | null }) => {
    useEffect(() => onPlotBox?.({ left: 40, width: 500 }), [onPlotBox]);
    return <div data-testid="chart" data-range={xRange?.join("-")} data-focus={focus ?? ""} />;
  },
}));
vi.mock("~/components/ui/use-chart-frame", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/ui/use-chart-frame")>()),
  useCssColors: (vars: Record<string, string>) => Object.fromEntries(Object.keys(vars).map((k) => [k, "#000000"])),
  // jsdom has no ResizeObserver to measure with.
  useElementWidth: () => [{ current: null }, 600],
}));

const to = 1_800_000_000;
const data: QueueMetricsData = {
  name: "payments",
  paused: false,
  history: [{ capturedOn: to - 60, deferredCount: 0, queuedCount: 3, readyCount: 3, activeCount: 1, failedCount: 0, totalCount: 9 }],
  statsAvailable: true,
  range: "24h",
  aggregate: "max",
  showTotal: false,
  from: new Date((to - 86400) * 1000).toISOString(),
  to: null,
  span: [to - 86400, to],
};

// The setup file stands in for useSearchParams. Each test gives it the query the page opens at.
const at = (url: string, node: React.ReactNode) => {
  vi.mocked(useSearchParams).mockReturnValue([new URL(url, "http://localhost").searchParams, vi.fn()]);
  return render(<MemoryRouter>{node}</MemoryRouter>);
};

const extensions = {
  figures: <p>Range figures</p>,
  tabs: [{ key: "throughput", label: "Throughput", content: <p>Throughput chart</p> }],
  chartFooter: (chart: "waiting" | "active", plot: PlotBox) => <p>{`${chart} marks at ${plot.left}`}</p>,
};

describe("QueueMetricsPage", () => {
  it("draws the series ?focus names in front of its chart's others until a click in that chart", async () => {
    at("/queues/payments/metrics?focus=failed", <QueueMetricsPage data={data} />);

    const charts = () => screen.getAllByTestId("chart").map((c) => c.getAttribute("data-focus"));
    expect(charts()).toEqual(["", "1"]);
    expect(screen.getByText("Failed").parentElement).toHaveClass("font-semibold");
    expect(screen.getByText("Active").parentElement).toHaveClass("opacity-40");

    fireEvent.click(screen.getAllByTestId("chart")[1]);
    await waitFor(() => expect(charts()).toEqual(["", ""]));
    expect(screen.getByText("Active").parentElement).not.toHaveClass("opacity-40");
  });

  it("draws a gray chart with a note on how to record stats, in place of the charts, without stats", () => {
    at("/queues/payments/metrics", <QueueMetricsPage data={{ ...data, statsAvailable: false }} extensions={extensions} />);

    expect(screen.queryByTestId("chart")).toBeNull();
    expect(screen.queryByText("Range figures")).toBeNull();
    expect(screen.getByRole("note")).toHaveTextContent("This page's charts need queue stats. Construct pg-boss with persistQueueStats: true to record them.");
    expect(screen.getByRole("link", { name: "persistQueueStats: true" })).toHaveAttribute("href", "https://pgboss.io/api/constructor#persistqueuestats");
  });

  it("draws both charts over the whole range, with no tabs of its own", () => {
    at("/queues/payments/metrics", <QueueMetricsPage data={data} />);

    expect(screen.getAllByTestId("chart").map((c) => c.getAttribute("data-range"))).toEqual([`${to - 86400}-${to}`, `${to - 86400}-${to}`]);
    expect(screen.queryByRole("group", { name: "Chart" })).toBeNull();
  });

  it("adds an overlay's figures, its tabs after Backlog, and what it draws under each chart", () => {
    at("/queues/payments/metrics", <QueueMetricsPage data={data} extensions={extensions} />);

    expect(screen.getByText("Range figures")).toBeInTheDocument();
    const group = screen.getByRole("group", { name: "Chart" });
    expect([...group.querySelectorAll("button")].map((t) => t.textContent)).toEqual(["Backlog", "Throughput"]);
    expect(screen.getByText("waiting marks at 40")).toBeInTheDocument();
    expect(screen.getByText("active marks at 40")).toBeInTheDocument();
    expect(screen.queryByText("Throughput chart")).toBeNull();
  });

  it("opens on the tab in ?chart, without the controls only the backlog charts use", () => {
    at("/queues/payments/metrics?chart=throughput", <QueueMetricsPage data={data} extensions={extensions} />);

    expect(screen.getByText("Throughput chart")).toBeInTheDocument();
    expect(screen.getByText("Waiting").closest("[hidden]")).not.toBeNull();
    expect(screen.queryByText("Each point is the")).toBeNull();
  });

  it("puts an overlay's range control in the header, in place of the controls card", () => {
    at("/queues/payments/metrics", <QueueMetricsPage data={data} extensions={{ ...extensions, rangeControl: <p>Range switch</p> }} />);

    expect(screen.getByText("Range switch")).toBeInTheDocument();
    expect(screen.queryByText("Range")).toBeNull();
    expect(screen.getByText("Each point is the")).toBeInTheDocument();
  });

  it("puts Show total stored on the chart it adds a line to", () => {
    at("/queues/payments/metrics", <QueueMetricsPage data={data} />);

    expect(screen.getByText("Show total stored").closest("#active")).not.toBeNull();
  });

  it("records the chart width in place of the current entry, so Back leaves the page", async () => {
    const setSearchParams = vi.fn();
    vi.mocked(useSearchParams).mockReturnValue([new URLSearchParams(), setSearchParams]);
    render(<MemoryRouter><QueueMetricsPage data={data} /></MemoryRouter>);

    await waitFor(() => expect(setSearchParams).toHaveBeenCalled());
    const [params, options] = setSearchParams.mock.calls[0];
    expect(params.get("w")).toBe("600");
    expect(options).toMatchObject({ replace: true });
  });
});
