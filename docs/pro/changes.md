# Jobs and queues

The dashboard sends, retries, cancels, resumes and deletes jobs, adds and removes schedules, subscribes and unsubscribes queues, and publishes events. It records nothing about who made a change. Pro makes the same changes and adds the queue changes below. It checks each change against the user's [role](./roles.md) on the schema and records the change in the [audit log](./audit-log.md) before making it through pg-boss itself. If Pro can't record a change, it doesn't make it.

![A failed job's page, with its actions](../images/pro/job.webp){.light-only}
![A failed job's page, with its actions](../images/pro/job-dark.webp){.dark-only}

| Change | Where | Needs |
| - | - | - |
| Send a job | **Send job** on the overview, the jobs page and a queue's page | operator |
| Retry, cancel, resume a job | a job's page, and the job lists | operator |
| Delete a job | a job's page, and the job lists | admin |
| Create a queue | **Create Queue** on the queues page | admin |
| Pause or resume a queue | **Actions** on a queue's page, or **Resume queue** in the banner of a paused queue | admin |
| Delete a queue | **Actions** on a queue's page | admin |
| Add or remove a schedule | **Schedule Job** on the schedules page, a schedule's page | admin |
| Subscribe or unsubscribe a queue | **New Subscription** on the subscriptions page, an event's page | admin |
| Publish an event | **Publish** on an event's page | operator |

For many jobs at once, use [Operations](./operations.md).

On a schema that isn't on the version this Pro is built for, these controls are gone. A banner names both versions. See [pg-boss versions](./versions.md).
