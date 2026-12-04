<script setup>
// A tile opens the whole page it is cut from.
import queue from '../images/pro/queue.webp'
import queueDark from '../images/pro/queue-dark.webp'
import status from '../images/pro/status.webp'
import statusDark from '../images/pro/status-dark.webp'
import queuesHex from '../images/pro/queues-hex.webp'
import queuesHexDark from '../images/pro/queues-hex-dark.webp'
import alertRule from '../images/pro/alert-rule.webp'
import alertRuleDark from '../images/pro/alert-rule-dark.webp'
import operations from '../images/pro/operations.webp'
import operationsDark from '../images/pro/operations-dark.webp'
import group from '../images/pro/group.webp'
import groupDark from '../images/pro/group-dark.webp'
import { VPButton } from 'vitepress/theme'
</script>

<div class="buy-pro buy-pro-title">
  <VPButton tag="a" size="medium" theme="brand" text="Buy Pro" href="https://buy.polar.sh/polar_cl_YGSAhTFmC6APdILc2m8MtIABaLUbAJjSIjooL0pP4lc" />
</div>

# pg-boss Pro

pg-boss Pro is built and supported by the author of pg-boss for teams running pg-boss in production. It has two components, the Pro Console in the browser and the Pro API over HTTP. In the Pro Console, users manage the queues, jobs and operations their [role](./roles.md) allows, with each change recorded in the audit log. Through the Pro API, automation scripts and other systems call pg-boss's methods using an API token. Pro also adds single sign-on, Prometheus metrics, enhanced health monitoring and customizable alert rules that can notify whoever is on call by email, webhook or a paging service. Pro is sold as a yearly or monthly subscription that helps fund the ongoing maintenance of pg-boss.

![The Pro overview](../images/pro/overview.webp){.light-only}
![The Pro overview](../images/pro/overview-dark.webp){.dark-only}

<div class="pro-gallery">
  <figure>
    <img class="light-only" src="../images/pro/tile-health.webp" :data-zoom-src="queue" alt="A queue's health and figures">
    <img class="dark-only" src="../images/pro/tile-health-dark.webp" :data-zoom-src="queueDark" alt="A queue's health and figures">
    <figcaption><a href="/pro/queues#health">Queue health</a>From throughput history, with wait and run times and time to drain.</figcaption>
  </figure>
  <figure>
    <img class="light-only" src="../images/pro/tile-status.webp" :data-zoom-src="status" alt="The status page">
    <img class="dark-only" src="../images/pro/tile-status-dark.webp" :data-zoom-src="statusDark" alt="The status page">
    <figcaption><a href="/pro/status">Status page</a>Each queue's health day by day, with each day's verdicts and alerts in time order.</figcaption>
  </figure>
  <figure>
    <img class="light-only" src="../images/pro/tile-hex.webp" :data-zoom-src="queuesHex" alt="Every queue as a hexagon colored by its health">
    <img class="dark-only" src="../images/pro/tile-hex-dark.webp" :data-zoom-src="queuesHexDark" alt="Every queue as a hexagon colored by its health">
    <figcaption><a href="/pro/queues#hex-view">Hex view</a>Condensed queue health view, up to 500 at once.</figcaption>
  </figure>
  <figure>
    <img class="light-only" src="../images/pro/tile-alert-rule.webp" :data-zoom-src="alertRule" alt="An alert rule">
    <img class="dark-only" src="../images/pro/tile-alert-rule-dark.webp" :data-zoom-src="alertRuleDark" alt="An alert rule">
    <figcaption><a href="/pro/alert-rules">Alert rules</a>Stalls, backlogs and failures, sent by email, a webhook or a paging service.</figcaption>
  </figure>
  <figure>
    <img class="light-only" src="../images/pro/tile-operations.webp" :data-zoom-src="operations" alt="An operation">
    <img class="dark-only" src="../images/pro/tile-operations-dark.webp" :data-zoom-src="operationsDark" alt="An operation">
    <figcaption><a href="/pro/operations">Operations</a>Across multiple queues, including dead letter redrive.</figcaption>
  </figure>
  <figure>
    <img class="light-only" src="../images/pro/tile-group.webp" :data-zoom-src="group" alt="A group and its roles">
    <img class="dark-only" src="../images/pro/tile-group-dark.webp" :data-zoom-src="groupDark" alt="A group and its roles">
    <figcaption><a href="/pro/accounts#groups">Groups and roles</a>Accounts and groups, with roles per schema.</figcaption>
  </figure>
</div>

## Features

Pro includes every page of the dashboard. In Pro, roles, alert rules, the Pro API and metrics are set per schema.

| Feature | Dashboard | Pro |
| - | :-: | :-: |
| Overview and queues, with each queue's status and its counts over time | ✓ | ✓ |
| Jobs, filtered by state, queue and payload, with each job's details | ✓ | ✓ |
| Schedules, subscriptions and warnings | ✓ | ✓ |
| Several schemas, such as Production and Staging | ✓ | ✓ |
| [Schemas added and edited in the Pro Console](./schemas.md) | | ✓ |
| [Queue health](./queues.md#health) from throughput history, with wait and run times and time to drain | | ✓ |
| [Alert rules](./alert-rules.md) for a queue stalled or falling behind, a queue with no workers, thresholds on a queue's counts, rates and waits, pg-boss warnings, instances restarting, gone quiet or at a limit, and failed operations, each with its own thresholds and [versions](./alert-rules.md#versions) to compare or restore | | ✓ |
| Alerts by email, a webhook in Prometheus Alertmanager's format, or a [paging service](./destinations.md), each told when the alert closes | | ✓ |
| A [status page](./status.md) of each queue's health day by day, with each day's states and alerts in time order | | ✓ |
| [Operations](./operations.md) across multiple queues, including [dead letter redrive](./operations.md#redrive) | | ✓ |
| [Send, retry, cancel, resume and delete a job](./changes.md) | ✓ | ✓, by role and in the audit log |
| [Add and remove schedules](./changes.md) | ✓ | ✓, by role and in the audit log |
| [Subscribe and unsubscribe queues](./changes.md) | ✓ | ✓, by role and in the audit log |
| [Publish events](./changes.md) | ✓ | ✓, by role and in the audit log |
| [Create and delete queues](./changes.md) | | ✓ |
| Sign-in | One username and password shared by every user, through [basic authentication](../dashboard.md#basic-authentication) | An [account](./accounts.md) for each user, with its own password |
| [Groups](./accounts.md), with [roles](./roles.md) per schema | | ✓ |
| [Single sign-on](./sso.md) through an existing OpenID Connect provider | | ✓ |
| An [audit log](./audit-log.md) of every change | | ✓ |
| The [Pro API](./api.md), through which automation scripts and other systems (not workers) send, retry and redrive jobs and manage queues and schedules | | ✓ |
| [API tokens](./api-tokens.md) for service accounts, whose role decides which methods a token may call | | ✓ |
| Each queue's [live workers](./queues.md#queue-detail) and how much of their capacity is in use | | ✓ |
| Registered [instances](./instances.md) | ✓ | ✓, grouped by name and host, with what needs attention across them, and each instance's pool, CPU, memory or event loop marked at its limit |
| [Prometheus metrics](./metrics.md) at `/metrics`, for existing dashboards and alerting to scrape | | ✓ |
| [Logs as JSON](./environment.md#pgboss-pro-log-format), one object per line for a log collector | | ✓ |
| [Support](./support.md) from the author of pg-boss | | ✓ |

## Pricing

<div class="pro-plans">
  <div class="pro-plan">
    <div class="pro-plan-name">Annual</div>
    <div class="pro-plan-price">$1,000 <span>a year</span></div>
    <p>When the subscription ends, the organization keeps the right to install and use every version released until then.</p>
  </div>
  <div class="pro-plan">
    <div class="pro-plan-name">Monthly</div>
    <div class="pro-plan-price">$100 <span>a month</span></div>
    <p>When the subscription ends after 12 months or more, the organization keeps the right to install and use every version released until then.</p>
  </div>
</div>

Either plan covers one organization with no limit on users, installations or schemas. A subscription includes every new version and [support](./support.md). See [Renewal](./license.md#renewal) and [Cancellation](./license.md#cancellation).

Polar is the reseller and merchant of record. Polar takes the payment and shows the license key on its purchases page. The [license terms](https://npm.pgboss.io/terms) apply to every plan.

<div class="buy-pro">
  <VPButton tag="a" size="big" theme="brand" text="Buy Pro" href="https://buy.polar.sh/polar_cl_YGSAhTFmC6APdILc2m8MtIABaLUbAJjSIjooL0pP4lc" />
</div>

## Getting started

1. [Install and run](./install.md) Pro.
2. Open the setup link Pro prints to its log, and create the first global administrator.
3. Give the default alert rules a [destination](./destinations.md) so that their alerts send notifications.
