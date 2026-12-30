import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import type { AlignedData } from 'uplot'
import { PageHeader } from '~/components/ui/page-header'
import { PausedBadge } from '~/components/paused-badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '~/components/ui/card'
import { Checkbox } from '~/components/ui/checkbox'
import { FilterSelect } from '~/components/ui/filter-select'
import { ToggleGroup, ToggleGroupItem } from '~/components/ui/toggle-group'
import { UplotChart, type PlotBox, type UplotSeries } from '~/components/ui/uplot-chart'
import { useCssColors, useElementWidth } from '~/components/ui/use-chart-frame'
import { COLOR_VARS, ChartLegend, StatsPlaceholder, useWaitingChart } from '~/components/queue-backlog'
import { METRICS_RANGES } from '~/lib/queue-metrics'
import type { QueueMetricsData } from '~/lib/queue-metrics.server'
import { cn } from '~/lib/utils'

const AGG_OPTIONS = [
  { value: 'max', label: 'Highest in its bucket' },
  { value: 'min', label: 'Lowest in its bucket' },
  { value: 'avg', label: 'Average of its bucket' },
]

// The charts on this page move one cursor together.
const SYNC_KEY = 'queue-metrics'

const DEFAULT_WIDTH = 800
const CHART_HEIGHT = 280

/**
 * The series `?focus` can name: its chart, its index there, and its legend label. The queue page's
 * counts set it. The count clicked then stands out in front of its chart's other series.
 */
const FOCUS: Record<string, { chart: 'waiting' | 'active', index: number, label: string }> = {
  ready: { chart: 'waiting', index: 0, label: 'Ready' },
  active: { chart: 'active', index: 0, label: 'Active' },
  failed: { chart: 'active', index: 1, label: 'Failed' },
}

/** The tab that holds this page's own two charts, when an overlay adds tabs beside it. */
const BACKLOG_TAB = 'backlog'

/** What an overlay adds to the metrics page. */
export interface QueueMetricsExtensions {
  /** Under the controls, above the charts. */
  figures?: ReactNode
  /** More charts, each a tab after Backlog, which holds the page's own two. The tab shown is kept in `?chart`. */
  tabs?: Array<{ key: string, label: string, content: ReactNode }>
  /** Drawn under each of the page's own charts, lined up with its plot. */
  chartFooter?: (chart: 'waiting' | 'active', plot: PlotBox) => ReactNode
  /**
   * The overlay's own range control, in the page header. It takes the place of the Range menu and
   * its custom start and end, and keeps the range in `?range`.
   */
  rangeControl?: ReactNode
}

const inputClass = cn(
  'h-[38px] rounded-lg border px-3 py-2 text-sm shadow-sm',
  'bg-[var(--surface-card)] border-[var(--border-strong)] text-[var(--text-primary)]',
  'focus:outline-none focus:border-[var(--border-focus)]'
)

// ISO (UTC) ↔ value for a <input type="datetime-local"> (local wall-clock, minute precision).
function toLocalInput (iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function fromLocalInput (value: string): string | null {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function ChartCard ({ id, title, description, legend, control, children }: {
  id: string
  title: string
  description: string
  legend: ReactNode
  /** A setting for this chart alone, under its legend. */
  control?: ReactNode
  children: ReactNode
}) {
  return (
    <Card id={id} className="scroll-mt-4">
      <CardHeader className="flex-wrap items-start">
        <div>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
        {control
          ? <div className="flex flex-col items-end gap-2">{legend}{control}</div>
          : legend}
      </CardHeader>
      <CardContent className="py-4">{children}</CardContent>
    </Card>
  )
}

function ChartPlaceholder ({ children }: { children: ReactNode }) {
  return (
    <div
      className="flex items-center justify-center text-sm text-[var(--text-tertiary)]"
      style={{ height: CHART_HEIGHT }}
    >
      {children}
    </div>
  )
}

/**
 * A queue's counts over a chosen range: what is waiting, by why, and what is active and failed.
 * An overlay can add figures above the charts and more charts as tabs beside them.
 */
export function QueueMetricsPage ({ data, extensions = {} }: { data: QueueMetricsData, extensions?: QueueMetricsExtensions }) {
  const { name, paused, history, statsAvailable, range, aggregate, showTotal, from, to, span } = data
  const [searchParams, setSearchParams] = useSearchParams()

  const [mounted, setMounted] = useState(false)
  // Both charts span the same width, so one measurement sizes both and sets the `w` param.
  const [chartWrapRef, chartWidth] = useElementWidth<HTMLDivElement>(DEFAULT_WIDTH)
  const colors = useCssColors(COLOR_VARS)
  const [plots, setPlots] = useState<Partial<Record<'waiting' | 'active', PlotBox>>>({})

  const tabs = extensions.tabs ?? []
  const requested = searchParams.get('chart')
  const tab = tabs.some((t) => t.key === requested) ? requested! : BACKLOG_TAB
  const focusParam = searchParams.get('focus')
  // A click in a chart brings its faded series back. Kept in state, where it reloads nothing, unlike the URL.
  const [dismissed, setDismissed] = useState<string | null>(null)
  const focus = focusParam != null && focusParam !== dismissed ? FOCUS[focusParam] ?? null : null
  const clearFocus = () => setDismissed(focusParam)
  const focusIn = (chart: 'waiting' | 'active') => (focus?.chart === chart ? focus : null)

  // `replace` for a change the page makes itself, so Back still leaves the page.
  const setParam = (updates: Record<string, string | null>, replace = false) => {
    const params = new URLSearchParams(searchParams)
    // Left in old links by the series chips this page used to have.
    params.delete('series')
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) params.delete(key)
      else params.set(key, value)
    }
    setSearchParams(params, { preventScrollReset: true, replace })
  }

  useEffect(() => setMounted(true), [])

  // Push the measured width into the `w` param (debounced) so the server downsamples to fit. Only
  // when it has moved enough to matter, to avoid a refetch loop on sub-pixel resizes.
  const currentW = Number(searchParams.get('w')) || DEFAULT_WIDTH
  useEffect(() => {
    if (Math.abs(chartWidth - currentW) <= 8) return
    const timer = setTimeout(() => setParam({ w: String(chartWidth) }, true), 250)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartWidth, currentW])

  // Bottom to top: Ready, Blocked, Deferred. Each series' own counts; the chart does the stacking.
  const { data: waitingData, series: waitingSeries, legend: waitingLegend } = useWaitingChart(history, colors, focusIn('waiting')?.label)
  const x = useMemo(() => history.map((p) => p.capturedOn), [history])

  const workData = useMemo<AlignedData>(
    () => [
      x,
      history.map((p) => p.activeCount),
      history.map((p) => p.failedCount),
      ...(showTotal ? [history.map((p) => p.totalCount)] : []),
    ],
    [x, history, showTotal]
  )
  const workSeries = useMemo<UplotSeries[]>(
    () => colors
      ? [
          { label: 'Active', stroke: colors.active },
          { label: 'Failed', stroke: colors.failed },
          ...(showTotal ? [{ label: 'Total stored', stroke: colors.total, width: 1.5, dash: [4, 4] }] : []),
        ]
      : [],
    [colors, showTotal]
  )
  const onPlot = useMemo(() => ({
    waiting: (box: PlotBox) => setPlots((p) => ({ ...p, waiting: box })),
    active: (box: PlotBox) => setPlots((p) => ({ ...p, active: box })),
  }), [])

  const latest = history.length > 0 ? history[history.length - 1] : null

  const theme = colors ? { grid: colors.grid, text: colors.text } : null
  const canRenderChart = mounted && theme != null && history.length > 0
  const placeholder = history.length === 0 ? 'No data points in this range.' : 'Loading chart…'
  const footer = (chart: 'waiting' | 'active') => {
    const plot = plots[chart]
    return canRenderChart && plot && extensions.chartFooter ? extensions.chartFooter(chart, plot) : null
  }
  const backlog = tab === BACKLOG_TAB
  // In the controls card it stacks under its label, as the Range menu does. Beside an overlay's tabs it sits in a row.
  const compact = Boolean(extensions.rangeControl)
  const pointControl = (
    <label className={compact ? 'flex items-center gap-2 text-xs text-[var(--text-tertiary)]' : 'flex flex-col gap-1'}>
      <span className={compact ? undefined : 'pgb-eyebrow'}>Each point is the</span>
      <FilterSelect<string>
        value={aggregate}
        options={AGG_OPTIONS}
        onChange={(value) => setParam({ agg: value })}
        size={compact ? 'xs' : 'default'}
      />
    </label>
  )

  return (
    <div className="space-y-4">
      <PageHeader
        parent={{ to: `/queues/${encodeURIComponent(name)}`, label: name }}
        title={`${name}: counts over time`}
        badge={<PausedBadge paused={paused} />}
        action={statsAvailable ? extensions.rangeControl : undefined}
      />

      {!statsAvailable ? (
        <Card>
          <CardContent className="py-4">
            <StatsPlaceholder height={CHART_HEIGHT} needs="This page's charts need queue stats." />
          </CardContent>
        </Card>
      ) : (
        <>
          {!extensions.rangeControl && (
            <Card>
              <CardContent className="flex flex-wrap items-end gap-4 py-4">
                <label className="flex flex-col gap-1">
                  <span className="pgb-eyebrow">Range</span>
                  <FilterSelect<string>
                    value={range}
                    options={METRICS_RANGES.map((r) => ({ value: r.value as string, label: r.label }))}
                    onChange={(value) => setParam({ range: value })}
                  />
                </label>

                {range === 'custom' && mounted && (
                  <>
                    <label className="flex flex-col gap-1">
                      <span className="pgb-eyebrow">From</span>
                      <input
                        type="datetime-local"
                        defaultValue={toLocalInput(from)}
                        onChange={(e) => setParam({ from: fromLocalInput(e.target.value) })}
                        className={inputClass}
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="pgb-eyebrow">To</span>
                      <input
                        type="datetime-local"
                        defaultValue={toLocalInput(to)}
                        onChange={(e) => setParam({ to: fromLocalInput(e.target.value) })}
                        className={inputClass}
                      />
                    </label>
                  </>
                )}

                {/* The point setting applies to the Backlog tab's charts only. */}
                {backlog && pointControl}
              </CardContent>
            </Card>
          )}

          {extensions.figures}

          {(tabs.length > 0 || extensions.rangeControl) && (
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              {tabs.length > 0
                ? (
                  <ToggleGroup
                    aria-label="Chart"
                    value={[tab]}
                    onValueChange={(value) => { if (value[0]) setParam({ chart: value[0] === BACKLOG_TAB ? null : value[0] }) }}
                  >
                    <ToggleGroupItem value={BACKLOG_TAB}>Backlog</ToggleGroupItem>
                    {tabs.map((t) => <ToggleGroupItem key={t.key} value={t.key}>{t.label}</ToggleGroupItem>)}
                  </ToggleGroup>
                  )
                : <span />}
              {extensions.rangeControl && backlog && pointControl}
            </div>
          )}

          {/* Hidden rather than unmounted on another tab, so the width measured here stays current. */}
          <div hidden={!backlog} className="space-y-4">
            <ChartCard
              id="waiting"
              title="Waiting"
              description="Every job not started yet, by why it is waiting. Together they are Queued."
              legend={waitingLegend}
            >
              <div ref={chartWrapRef} className="w-full" onClick={clearFocus}>
                {canRenderChart ? (
                  <UplotChart
                    data={waitingData}
                    series={waitingSeries}
                    width={chartWidth}
                    height={CHART_HEIGHT}
                    theme={theme}
                    zeroBased
                    stacked
                    syncKey={SYNC_KEY}
                    xRange={span ?? undefined}
                    onPlotBox={onPlot.waiting}
                    focus={focusIn('waiting')?.index}
                  />
                ) : (
                  <ChartPlaceholder>{placeholder}</ChartPlaceholder>
                )}
              </div>
              {footer('waiting')}
            </ChartCard>

            <ChartCard
              id="active"
              title="Active and failed"
              description="Jobs being worked, and failures still stored."
              control={
                <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)] select-none">
                  <Checkbox
                    checked={showTotal}
                    onCheckedChange={(checked) => setParam({ total: checked ? '1' : null })}
                  />
                  Show total stored
                </label>
              }
              legend={
                <ChartLegend
                  entries={[
                    { label: 'Active', cssVar: COLOR_VARS.active, value: latest?.activeCount ?? null },
                    { label: 'Failed', cssVar: COLOR_VARS.failed, value: latest?.failedCount ?? null },
                    ...(showTotal ? [{ label: 'Total stored', cssVar: COLOR_VARS.total, value: latest?.totalCount ?? null }] : []),
                  ]}
                  focus={focusIn('active')?.label}
                />
              }
            >
              <div onClick={clearFocus}>
                {canRenderChart ? (
                  <UplotChart
                    data={workData}
                    series={workSeries}
                    width={chartWidth}
                    height={CHART_HEIGHT}
                    theme={theme}
                    zeroBased
                    syncKey={SYNC_KEY}
                    xRange={span ?? undefined}
                    onPlotBox={onPlot.active}
                    focus={focusIn('active')?.index}
                  />
                ) : (
                  <ChartPlaceholder>{placeholder}</ChartPlaceholder>
                )}
              </div>
              {footer('active')}
            </ChartCard>

            <p className="text-xs text-[var(--text-tertiary)]">Blocked is Queued less Ready and Deferred.</p>
          </div>
          {!backlog && tabs.find((t) => t.key === tab)?.content}
        </>
      )}
    </div>
  )
}
