import type * as types from 'pg-boss'

export type HttpJsonRecord = Record<string, unknown>
export type HttpNullableJsonRecord = HttpJsonRecord | null
export type HttpDateInput = string | number

/**
 * @minLength 1
 */
export type HttpQueueName = string

/**
 * @minLength 1
 */
export type HttpEventName = string

export type HttpErrorResult = {
  ok: false
  error: { message: string }
}

export type HttpHtmlResponse = string

export type HttpGroupOptions = types.GroupOptions

export type HttpGroupConcurrencyConfig = types.GroupConcurrencyConfig

export type HttpQueueOptions = types.QueueOptions

export type HttpJobOptions = types.JobOptions

export type HttpSendOptions = Omit<types.SendOptions, 'db'>

export type HttpScheduleOptions = Omit<types.ScheduleOptions, 'db'>

export type HttpFetchOptions = Omit<types.FetchOptions, 'db'>

export type HttpFindJobsOptions = Omit<types.FindJobsOptions, 'db' | 'data' | 'where'> & {
  data?: HttpJsonRecord
  where?: Omit<NonNullable<types.FindJobsOptions['where']>, 'data'> & { data?: HttpJsonRecord }
}

export type HttpRedrivePreviewOptions = Omit<types.RedrivePreviewOptions, 'db' | 'data'> & {
  data?: HttpJsonRecord
}

export type HttpRedriveOptions = Omit<types.RedriveOptions, 'db' | 'data'> & {
  data?: HttpJsonRecord
}

export type HttpInsertOptions = Omit<types.InsertOptions, 'db'>

export type HttpCompleteOptions = Omit<types.CompleteOptions, 'db'>

export type HttpUpdateOptions = Omit<types.UpdateOptions, 'db'>

export type HttpUpdateResult = types.UpdateResponse

export type HttpUpsertResult = types.UpsertResponse

export type HttpJobInsert = types.JobInsert<HttpJsonRecord>

export type HttpFlowJob = Omit<types.FlowJob, 'data' | 'options'> & {
  data?: HttpJsonRecord
  options?: Omit<HttpJobInsert, 'data'>
}

export type HttpJob = Omit<types.Job<HttpJsonRecord>, 'signal'>

export type HttpJobWithMetadata = Omit<
  types.JobWithMetadata<HttpJsonRecord>,
  'signal' | 'heartbeatOn' | 'singletonOn' | 'output' | 'sourceOutput'
> & {
  singletonOn: string | null
  output: HttpJsonRecord
  sourceOutput: HttpJsonRecord | null
}

export type HttpCommandResponse = types.CommandResponse

export type HttpDependencyRef = types.DependencyRef

export type HttpQueueResult = types.QueueResult

export type HttpSchedule = Omit<types.Schedule, 'data' | 'options'> & {
  data?: HttpJsonRecord
  options?: HttpSendOptions
}

export type HttpBamStatusSummary = types.BamStatusSummary

export type HttpSubscription = types.Subscription

// The type is any string, so a proxy older than a warning type still returns its rows.
export type HttpPersistedWarning = Omit<types.PersistedWarning, 'type' | 'data'> & {
  type: string
  data: HttpJsonRecord | null
}

export type HttpMetaResult = {
  states: Record<string, string>
  policies: Record<string, string>
  events: Record<string, string>
  scheduleKinds: Record<string, string>
  scheduleMissedPolicies: Record<string, string>
}

export type HttpMetaResponse = {
  ok: true
  result: HttpMetaResult
}

export type HttpSendRequest = {
  name: HttpQueueName
  data?: HttpNullableJsonRecord
  options?: HttpSendOptions
}

export type HttpSendResponse = {
  ok: true
  result: string | null
}

export type HttpSendAfterRequest = {
  name: HttpQueueName
  data?: HttpNullableJsonRecord
  options?: HttpSendOptions | null
  after: HttpDateInput
}

export type HttpSendAfterResponse = HttpSendResponse

export type HttpSendThrottledRequest = {
  name: HttpQueueName
  data?: HttpNullableJsonRecord
  options?: HttpSendOptions | null
  seconds: number
  key?: string
}

export type HttpSendThrottledResponse = HttpSendResponse

export type HttpSendDebouncedRequest = {
  name: HttpQueueName
  data?: HttpNullableJsonRecord
  options?: HttpSendOptions | null
  seconds: number
  key?: string
}

export type HttpSendDebouncedResponse = HttpSendResponse

export type HttpInsertRequest = {
  name: HttpQueueName
  jobs: HttpJobInsert[]
  options?: HttpInsertOptions
}

export type HttpInsertResponse = {
  ok: true
  result: string[] | null
}

export type HttpUpdateRequest = {
  name: HttpQueueName
  data?: HttpNullableJsonRecord
  options: HttpUpdateOptions
}

export type HttpUpdateResponse = {
  ok: true
  result: HttpUpdateResult
}

export type HttpUpsertRequest = HttpUpdateRequest

export type HttpUpsertResponse = {
  ok: true
  result: HttpUpsertResult
}

export type HttpFlowRequest = {
  jobs: HttpFlowJob[]
}

export type HttpFlowResponse = {
  ok: true
  result: Record<string, string>
}

export type HttpFetchRequest = {
  name: HttpQueueName
  options?: HttpFetchOptions
}

export type HttpFetchResponse = {
  ok: true
  result: HttpJobWithMetadata[] | HttpJob[]
}

export type HttpSubscribeRequest = {
  event: HttpEventName
  name: HttpQueueName
}

export type HttpSubscribeResponse = {
  ok: true
  result: null
}

export type HttpUnsubscribeRequest = HttpSubscribeRequest

export type HttpUnsubscribeResponse = HttpSubscribeResponse

export type HttpGetSubscriptionsResponse = {
  ok: true
  result: HttpSubscription[]
}

export type HttpPublishRequest = {
  event: HttpEventName
  data?: HttpNullableJsonRecord
  options?: HttpSendOptions
}

export type HttpPublishResponse = HttpSubscribeResponse

export type HttpJobAttempt = types.JobAttempt

export type HttpJobIdOrAttempt = string | string[] | HttpJobAttempt | HttpJobAttempt[]

export type HttpCancelRequest = {
  name: HttpQueueName
  id: HttpJobIdOrAttempt
}

export type HttpCancelResponse = {
  ok: true
  result: HttpCommandResponse
}

export type HttpResumeRequest = {
  name: HttpQueueName
  id: string | string[]
}

export type HttpResumeResponse = HttpCancelResponse

export type HttpRetryRequest = HttpResumeRequest

export type HttpRetryResponse = HttpCancelResponse

export type HttpDeleteJobRequest = HttpCancelRequest

export type HttpDeleteJobResponse = HttpCancelResponse

export type HttpTouchRequest = HttpCancelRequest

export type HttpTouchResponse = HttpCancelResponse

export type HttpRedriveRequest = {
  name: HttpQueueName
  options?: HttpRedriveOptions
}

export type HttpRedriveResponse = {
  ok: true
  result: number
}

export type HttpPreviewRedriveRequest = {
  name: HttpQueueName
  options?: HttpRedrivePreviewOptions
}

export type HttpPreviewRedriveResponse = {
  ok: true
  result: types.RedrivePreview
}

export type HttpDeleteQueuedJobsRequest = {
  name: HttpQueueName
}

export type HttpDeleteJobsResponse = {
  ok: true
  result: number
}

export type HttpDeleteQueuedJobsResponse = HttpDeleteJobsResponse

export type HttpDeleteStoredJobsRequest = {
  name: HttpQueueName
}

export type HttpDeleteStoredJobsResponse = HttpDeleteJobsResponse

export type HttpDeleteAllJobsRequest = {
  name?: HttpQueueName
}

export type HttpDeleteAllJobsResponse = {
  ok: true
  result: number | null
}

export type HttpCompleteRequest = {
  name: HttpQueueName
  id: HttpJobIdOrAttempt
  data?: HttpNullableJsonRecord
  options?: HttpCompleteOptions
}

export type HttpCompleteResponse = HttpCancelResponse

export type HttpFailRequest = {
  name: HttpQueueName
  id: HttpJobIdOrAttempt
  data?: HttpNullableJsonRecord
}

export type HttpFailResponse = HttpCancelResponse

export type HttpFindJobsResponse = {
  ok: true
  result: HttpJobWithMetadata[]
}

export type HttpGetDependenciesResponse = {
  ok: true
  result: HttpDependencyRef[]
}

export type HttpGetDependentsResponse = {
  ok: true
  result: HttpDependencyRef[]
}

export type HttpCreateQueueOptions = HttpQueueOptions & {
  policy?: string
  partition?: boolean
  deadLetter?: string
  warningQueueSize?: number
  notify?: boolean
}

export type HttpCreateQueueRequest = {
  name: HttpQueueName
  options?: HttpCreateQueueOptions
}

export type HttpCreateQueueResponse = HttpSubscribeResponse

export type HttpGetBlockedKeysResponse = {
  ok: true
  result: string[]
}

export type HttpUpdateQueueOptions = Omit<HttpQueueOptions, 'retryDelayMax' | 'heartbeatSeconds'> & {
  deadLetter?: string | null
  retryDelayMax?: number | null
  heartbeatSeconds?: number | null
  warningQueueSize?: number
  notify?: boolean
}

export type HttpUpdateQueueRequest = {
  name: HttpQueueName
  options?: HttpUpdateQueueOptions
}

export type HttpUpdateQueueResponse = HttpSubscribeResponse

export type HttpDeleteQueueRequest = {
  name: HttpQueueName
}

export type HttpDeleteQueueResponse = HttpSubscribeResponse

export type HttpPauseQueueRequest = {
  name: HttpQueueName
}

export type HttpPauseQueueResponse = HttpSubscribeResponse

export type HttpResumeQueueRequest = {
  name: HttpQueueName
}

export type HttpResumeQueueResponse = HttpSubscribeResponse

export type HttpGetQueuesResponse = {
  ok: true
  result: HttpQueueResult[]
}

export type HttpGetQueueResponse = {
  ok: true
  result: HttpQueueResult | null
}

export type HttpQueueStats = types.QueueStats

export type HttpGetQueueStatsResponse = {
  ok: true
  result: HttpQueueStats[]
}

export type HttpIndexBloatOptions = types.IndexBloatOptions

export type HttpReindexOptions = types.ReindexOptions

export type HttpSuperviseOptions = types.SuperviseOptions

export type HttpSuperviseRequest = {
  name?: HttpQueueName
  options?: HttpSuperviseOptions
}

export type HttpSuperviseResponse = HttpSubscribeResponse

export type HttpIsInstalledResponse = {
  ok: true
  result: boolean
}

export type HttpSchemaVersionResponse = {
  ok: true
  result: number | null
}

export type HttpScheduleRequest = {
  name: HttpQueueName
  cron: string
  data?: HttpNullableJsonRecord
  options?: HttpScheduleOptions
}

export type HttpScheduleResponse = HttpSubscribeResponse

export type HttpUnscheduleRequest = {
  name: HttpQueueName
  key?: string
}

export type HttpUnscheduleResponse = HttpSubscribeResponse

export type HttpGetSchedulesResponse = {
  ok: true
  result: HttpSchedule[]
}

export type HttpGetScheduleResponse = {
  ok: true
  result: HttpSchedule | null
}

export type HttpPreviewScheduleResponse = {
  ok: true
  result: Date[]
}

export type HttpGetReindexCommandsResponse = {
  ok: true
  result: string[]
}

export type HttpGetBamStatusResponse = {
  ok: true
  result: HttpBamStatusSummary[]
}

export type HttpGetWarningsResponse = {
  ok: true
  result: HttpPersistedWarning[]
}
