# Queues

Pro shows the dashboard's queue pages with its own additions beside them.

## Health

Pro judges each queue over the last hour from the stats pg-boss records. Pro compares the queue's arrivals with what finished, and its backlog with what it usually holds. Here and on every queue page, finishing counts jobs that completed or failed:

| Verdict | Means |
| - | - |
| Keeping up | Finishing what arrives. |
| Recovering | Working off a backlog that is shrinking. |
| Absorbing a spike | More arriving than finishing, for now. An alert rule can treat a spike that lasts as falling behind. |
| Falling behind | More arriving than finishing, and the backlog growing past what is usual. |
| Stalled | Jobs ready and nothing finishing. |

A queue with too little counted in the hour has no verdict. A queue `pauseQueue()` paused has none either, because its backlog and silence would read as a stall. Health needs `persistQueueStats` on the pg-boss instances that run the monitor.

## Queues

The queue list shows each queue's rates, health, time to drain and workers, with the figures across every queue above them. The range runs from an hour up to thirty days or as far back as pg-boss keeps stats, whichever is shorter. **Table**, **Cards** and **Hex** are three views of the same list. **Needs attention** sorts the queues that need attention first. The list refreshes every 15 seconds while the tab is visible.

### Table view

The table is the dashboard's [queue list](../dashboard.md#queues), ten queues to a page. Pro adds each queue's health, arrival and finishing rates, time to drain and busy slots to it.

A slot holds one job. Each `work()` call has `localConcurrency × batchSize` slots, the most jobs it can have active at once. A queue's slots are that product added up over the live instances working the queue. Busy slots are the jobs those instances had active at their last heartbeats. Every slot busy means more workers would add throughput.

Time to drain compares arrivals with finishing over the last 15 minutes, and the ready count with what the queue usually holds:

| Value | Means |
| - | - |
| Not draining | Jobs are arriving and almost nothing is finishing. |
| Growing | More is arriving than finishing, with more than 20 jobs ready above usual. It shows how fast the backlog grows and about how many more jobs running at once would keep up. |
| Clears in | More is finishing than arriving, with more than 20 jobs ready above usual. It shows about how long until the backlog is back to usual. |
| Keeping up | The backlog is within 20 jobs of usual, or arrivals and finishing are about even. |

This **Keeping up** reads the last 15 minutes. It can differ from the health verdict of the same name, which reads the hour. A paused queue shows no time to drain.

![The Table view](../images/pro/queues-table.webp){.light-only}
![The Table view](../images/pro/queues-table-dark.webp){.dark-only}

### Cards view

Each queue gets a card, ten to a page.

![The Cards view](../images/pro/queues.webp){.light-only}
![The Cards view](../images/pro/queues-dark.webp){.dark-only}

### Hex view

Each queue is a hexagon colored by its health, up to 500 to a page. The hexagons get smaller as a page holds more. The smallest hexagons show the first letter of each part of the name. On them, `payments-final` reads `pf`. Hover over a hexagon for the queue's name, health and counts.

Over a range longer than an hour, a hexagon shows the lower of the queue's health now and the lowest health it held for 5 minutes or more in the range. A longer range doesn't show a queue as healthier than a shorter range does. The hover shows how long the low point lasted.

**Size** above the hexagons sets how small they may get: **Fit** shrinks them to fit about a screen, **Names** keeps every queue's name, and **Details** adds each queue's ready count. The choice is remembered. **Show** in the toolbar keeps the Hex view to the queues **Not keeping up**, which hides every hexagon colored Keeping up or Not judged. The filter covers every queue, including those past the first 500.

A refresh or a change of range recolors each queue where it is. The order changes only when the sort, filter or page does. A new queue goes at the end.

![The Hex view, each queue a hexagon colored by its health](../images/pro/queues-hex.webp){.light-only}
![The Hex view, each queue a hexagon colored by its health](../images/pro/queues-hex-dark.webp){.dark-only}

## Queue detail

A queue's page adds its arrival and finishing rates and p95 wait and run times over the last hour against the hour before, time to drain, and its health with the reasons for it. One chart panel switches between **Backlog**, **Throughput**, **Wait time** and **Run time** over the last hour. The throughput chart shades **Arrivals ahead** where more arrived than finished. Without `persistQueueStats` the figures read as dashes and the chart panel is gray, with a note on how to record stats.

The sidebar lists each `work()` call on the queue, with its instance and its busy slots, from the [instance registry](./instances.md). A pill beside the instance names the first of the instance's own checks that fails (event loop, then CPU, then memory, as on the [instances page](./instances.md)), or reads **Healthy** when every check passes. An instance started with `registerInstance: false`, or on a pg-boss version before 12.36, can work the queue without appearing there.

![The Workers card on a queue's page](../images/pro/queue-workers.webp){.light-only width=384}
![The Workers card on a queue's page](../images/pro/queue-workers-dark.webp){.dark-only width=384}

The backlog chart is the Waiting chart from the dashboard's [metrics page](../dashboard.md#queue-metrics), with ready, blocked and deferred jobs stacked. **View metrics** opens the metrics page on the chart shown. Each count opens it at that count's chart.

Pro's metrics page is the dashboard's, with the range's rates and p95 wait and run times above the charts, and **Throughput**, **Wait time** and **Run time** as tabs after **Backlog**. The range switch in its header runs from 1h to 30d, as on the queue list. A range is measured against the one before it when pg-boss keeps stats for twice its length.

![A queue's metrics page](../images/pro/queue-metrics.webp){.light-only}
![A queue's metrics page](../images/pro/queue-metrics-dark.webp){.dark-only}

Under the charts, a row of changes marks users' changes through the Pro Console (from the audit log) and events from the instances working the queue. An instance mark shows the time the instance started, stopped, went quiet, or started on a new pg-boss version. A bar marks each time the queue was paused, from `pauseQueue()` to `resumeQueue()`, whoever paused it. Pro's evaluator records a pause when its once-a-minute pass sees it. A pause that started and ended while Pro was stopped isn't recorded.

![A queue's page](../images/pro/queue.webp){.light-only}
![A queue's page](../images/pro/queue-dark.webp){.dark-only}

If a queue's `deleteAfterSeconds` is shorter than the monitor pass, the queue deletes finished jobs before the monitor counts them. The page warns about the short `deleteAfterSeconds` above the charts. Throughput and wait and run times read low, because those jobs aren't counted.

Wait and run times need pg-boss 12.36 or later.
