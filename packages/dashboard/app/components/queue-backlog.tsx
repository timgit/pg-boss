import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { LineChart } from 'lucide-react'
import type { AlignedData } from 'uplot'
import { SchemaLink } from '~/components/schema-link'
import { Card, CardContent, CardHeader, CardTitle } from '~/components/ui/card'
import { Count } from '~/components/ui/count'
import { UplotChart, type PlotBox, type UplotSeries } from '~/components/ui/uplot-chart'
import { useCssColors, useElementWidth, withAlpha } from '~/components/ui/use-chart-frame'
import { PREVIEW_SECONDS, waitingBreakdown } from '~/lib/queue-metrics'
import { cn } from '~/lib/utils'
import type { QueueStatsPoint } from '~/lib/types'

/** The CSS variable behind each series' color, and the axes'. Resolved to concrete colors for the canvas. */
export const COLOR_VARS = {
  ready: '--stats-ready',
  blocked: '--stats-blocked',
  deferred: '--neutral-400',
  active: '--state-active-dot',
  failed: '--error-600',
  total: '--text-secondary',
  grid: '--border-default',
  text: '--text-tertiary',
}

export const BLOCKED_LABEL = 'Blocked by a flow parent'

/** Opacity of the stacked areas, so the grid still shows through. */
export const FILL_ALPHA = 0.4

export { PREVIEW_SECONDS }

const PREVIEW_HEIGHT = 160

export const metricsPath = (name: string) => `/queues/${encodeURIComponent(name)}/metrics`

export interface LegendEntry {
  label: string
  /** CSS variable for the swatch; none for a figure the chart does not draw. */
  cssVar?: string
  value: number | null
}

/**
 * A chart's series beside its title, each with its latest value, then any figure set off after a rule.
 * With `focus`, the series of that label stands out and the others fade, as the chart draws them.
 */
export function ChartLegend ({ entries, after, focus }: { entries: LegendEntry[], after?: LegendEntry, focus?: string | null }) {
  const item = (e: LegendEntry) => (
    <span
      key={e.label}
      className={cn('inline-flex items-center gap-1.5', focus && e.cssVar && (e.label === focus ? 'font-semibold' : 'opacity-40'))}
    >
      {e.cssVar && <span className="h-2.5 w-2.5 rounded-sm" style={{ background: `var(${e.cssVar})` }} />}
      <span className="text-[var(--text-secondary)]">{e.label}</span>
      <span className="pgb-num text-[var(--text-primary)]">{e.value == null ? '—' : <Count value={e.value} />}</span>
    </span>
  )
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
      {entries.map(item)}
      {after && (
        <>
          <span className="h-3.5 w-px bg-[var(--border-strong)]" aria-hidden />
          {item(after)}
        </>
      )}
    </div>
  )
}

type Colors = NonNullable<ReturnType<typeof useCssColors<keyof typeof COLOR_VARS>>>

/**
 * The Waiting chart's data, series and legend: ready, blocked and deferred, stacked bottom to top
 * from each point's own counts. The metrics page and the queue page's backlog chart draw the same.
 * `focus` names the series the legend picks out.
 */
export function useWaitingChart (history: QueueStatsPoint[], colors: Colors | null, focus?: string | null) {
  const waiting = useMemo(() => waitingBreakdown(history), [history])
  const x = useMemo(() => history.map((p) => p.capturedOn), [history])
  const data = useMemo<AlignedData>(() => [x, waiting.ready, waiting.blocked, waiting.deferred], [x, waiting])
  const series = useMemo<UplotSeries[]>(
    () => colors
      ? [
          { label: 'Ready', stroke: colors.ready, fill: withAlpha(colors.ready, FILL_ALPHA), width: 1.5 },
          { label: BLOCKED_LABEL, stroke: colors.blocked, fill: withAlpha(colors.blocked, FILL_ALPHA), width: 1.5 },
          { label: 'Deferred', stroke: colors.deferred, fill: withAlpha(colors.deferred, FILL_ALPHA), width: 1.5 },
        ]
      : [],
    [colors]
  )
  const latest = history.length > 0 ? history[history.length - 1] : null
  const latestBlocked = waiting.blocked.length > 0 ? waiting.blocked[waiting.blocked.length - 1] : null
  const legend = (
    <ChartLegend
      entries={[
        { label: 'Ready', cssVar: COLOR_VARS.ready, value: latest?.readyCount ?? null },
        { label: BLOCKED_LABEL, cssVar: COLOR_VARS.blocked, value: latestBlocked },
        { label: 'Deferred', cssVar: COLOR_VARS.deferred, value: latest?.deferredCount ?? null },
      ]}
      after={{ label: 'Queued', value: latest?.queuedCount ?? null }}
      focus={focus}
    />
  )
  return { data, series, legend }
}

interface BacklogChartProps {
  name: string
  history: QueueStatsPoint[]
  /** The hour's end, in unix seconds. */
  until: number
  height?: number
  /** Drawn under the chart, lined up with its plot. */
  footer?: (plot: PlotBox) => ReactNode
}

/**
 * The metrics page's Waiting chart over the last hour, with its legend. The chart opens that page
 * for other ranges and the active and failed counts.
 */
export function BacklogChart ({ name, history, until, height = PREVIEW_HEIGHT, footer }: BacklogChartProps) {
  const [mounted, setMounted] = useState(false)
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(600)
  const colors = useCssColors(COLOR_VARS)
  const { data, series, legend } = useWaitingChart(history, colors)
  const [plot, setPlot] = useState<PlotBox | null>(null)
  useEffect(() => setMounted(true), [])

  const theme = colors ? { grid: colors.grid, text: colors.text } : null
  const href = `${metricsPath(name)}#waiting`

  return (
    <div className="flex flex-col gap-3">
      {legend}
      <div ref={wrapRef} className="w-full">
        {history.length === 0 ? (
          <div className="flex items-center justify-center text-sm text-[var(--text-tertiary)]" style={{ height }}>
            Nothing recorded in the last hour.
          </div>
        ) : (
          // The chart opens the Waiting chart. View metrics in the header is the named link, so the chart stays out of the tab order.
          <SchemaLink to={href} tabIndex={-1} aria-hidden="true" className="block cursor-pointer">
            {mounted && theme
              ? (
                <UplotChart
                  data={data}
                  series={series}
                  width={width}
                  height={height}
                  theme={theme}
                  zeroBased
                  stacked
                  legend={false}
                  xRange={[until - PREVIEW_SECONDS, until]}
                  onPlotBox={footer ? setPlot : undefined}
                />
                )
              : <div style={{ height }} />}
          </SchemaLink>
        )}
      </div>
      {/* Outside the link: what an overlay draws here may hold links of its own. */}
      {footer && plot && history.length > 0 && footer(plot)}
    </div>
  )
}

/**
 * The link from a queue page's charts to the queue's metrics page, for other ranges. Disabled, it is
 * plain text, where a schema records no stats and the page would have nothing to chart.
 */
export function ViewMetricsLink ({ to, disabled = false }: { to: string, disabled?: boolean }) {
  const content = (
    <>
      <LineChart className="h-3.5 w-3.5" aria-hidden="true" />
      View metrics
    </>
  )
  if (disabled) {
    return <span className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--text-tertiary)]">{content}</span>
  }
  return (
    <SchemaLink
      to={to}
      className="inline-flex items-center gap-1.5 text-sm font-medium text-primary-600 hover:text-primary-700 dark:text-primary-400 dark:hover:text-primary-300"
    >
      {content}
    </SchemaLink>
  )
}

/**
 * Where a chart goes when the schema records no stats: a fixed gray shape, never data, under a note
 * that says what needs stats and how to record them.
 */
export function StatsPlaceholder ({ needs, height = PREVIEW_HEIGHT }: { needs: ReactNode, height?: number }) {
  return (
    <div className="relative" style={{ height }}>
      <svg viewBox="0 0 500 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full" aria-hidden="true">
        {[20, 50, 80].map((y) => (
          <line key={y} x1="0" x2="500" y1={y} y2={y} stroke="var(--border-default)" vectorEffect="non-scaling-stroke" />
        ))}
        <path d="M0 100 L0 52 C60 46 110 34 180 32 S300 36 340 46 S440 58 500 60 L500 100 Z" fill="var(--text-tertiary)" fillOpacity={0.1} />
        <path d="M0 100 L0 74 C60 68 110 56 180 54 S300 58 340 66 S440 76 500 78 L500 100 Z" fill="var(--text-tertiary)" fillOpacity={0.16} />
      </svg>
      <div className="absolute inset-0 flex items-center justify-center p-4">
        <div role="note" className="max-w-md rounded-lg border border-[var(--border-default)] bg-[var(--surface-card)] px-4 py-3 text-center text-sm text-[var(--text-secondary)] shadow-sm">
          <p className="font-medium text-[var(--text-primary)]">No stats recorded</p>
          <p className="mt-0.5">
            {needs} Construct <span className="whitespace-nowrap">pg-boss</span> with{' '}
            <a href="https://pgboss.io/api/constructor#persistqueuestats" className="text-[var(--text-link)] hover:underline">
              <code className="whitespace-nowrap font-mono text-[0.85em]">persistQueueStats: true</code>
            </a>{' '}
            to record them.
          </p>
        </div>
      </div>
    </div>
  )
}

/** The queue page's Backlog card: the last hour of the Waiting chart, and View metrics for other ranges. */
export function BacklogPreview ({ name, history, until }: { name: string, history: QueueStatsPoint[], until: number }) {
  return (
    <Card id="backlog">
      <CardHeader className="flex-wrap items-center gap-x-4 gap-y-2">
        <CardTitle className="flex items-baseline gap-2">
          Backlog
          <span className="text-xs font-normal text-[var(--text-tertiary)]">Last hour</span>
        </CardTitle>
        <ViewMetricsLink to={metricsPath(name)} />
      </CardHeader>
      <CardContent className="py-4">
        <BacklogChart name={name} history={history} until={until} />
      </CardContent>
    </Card>
  )
}

/** The queue page's Backlog card where the schema records no stats: the chart in gray, and how to record them. */
export function BacklogPlaceholder ({ name }: { name: string }) {
  return (
    <Card id="backlog">
      <CardHeader className="flex-wrap items-center gap-x-4 gap-y-2">
        <CardTitle className="flex items-baseline gap-2">
          Backlog
          <span className="text-xs font-normal text-[var(--text-tertiary)]">Last hour</span>
        </CardTitle>
        <ViewMetricsLink to={metricsPath(name)} disabled />
      </CardHeader>
      <CardContent className="py-4">
        <StatsPlaceholder needs="The Backlog chart needs queue stats." />
      </CardContent>
    </Card>
  )
}
