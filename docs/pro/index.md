---
aside: false
---

# pg-boss Pro

pg-boss Pro is built and supported by the author of pg-boss for teams running pg-boss in production. It has two components, the Pro Console in the browser and the Pro API over HTTP. In the Pro Console, users manage the queues, jobs and operations their role allows, with each change recorded in the audit log. Through the Pro API, automation scripts and other systems call pg-boss's methods using an API token. Pro also adds single sign-on, Prometheus metrics, enhanced health monitoring and customizable alert rules that can notify whoever is on call by email, webhook or a paging service.

::: info
Pro is coming soon.
:::

![The Pro overview](../images/pro/overview.webp)

## Features

- Every page of the dashboard, with an account and password for each user
- Groups, with roles per schema, and an audit log of every change
- Queue health from throughput history, with wait and run times and time to drain
- Alert rules for a queue stalled or falling behind, a queue with no workers, thresholds on a queue's counts, rates and waits, pg-boss warnings, and instances restarting or at a limit
- Alerts by email, a webhook in Prometheus Alertmanager's format, or a paging service
- A status page of each queue's health day by day
- Operations across multiple queues, including dead letter redrive
- Single sign-on through an existing OpenID Connect provider
- The Pro API, with API tokens for service accounts
- Prometheus metrics, and logs as JSON
- Support from the author of pg-boss

## Pricing

| Plan | Price |
| - | - |
| Annual | $1,000 a year |
| Monthly | $100 a month |

Either plan covers one organization with no limit on users, installations or schemas. A subscription includes every new version and support. When an annual subscription ends, the organization keeps the right to install and use every version released until then. A monthly subscription earns the same right after 12 months or more.

A reseller sells Pro as the Merchant of Record named at checkout, and handles billing.

## Terms

The [pg-boss Pro license](https://npm.pgboss.io/terms) applies to every plan.

## Refunds

A payment is refunded in these cases:

- An annual payment is refunded in full when the subscription is cancelled within 30 days of its charge.
- A monthly payment is refunded in full when the subscription is cancelled within 7 days of its charge.
- Applicable law requires the refund, or the license provides for it.

To cancel within those windows and get the refund, write to [support@pgboss.io](mailto:support@pgboss.io). The subscription ends with the refund. Other payments aren't refunded.
