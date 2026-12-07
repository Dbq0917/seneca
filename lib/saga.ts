/* Copyright © 2026 Richard Rodger and other contributors, MIT License. */
'use strict'

import Nid from 'nid'

import { error as common_error, jsonic_stringify } from './common'

// Saga (compensating step table) orchestration.
//
// The three rules below are the whole contract of this module; the instance
// method `seneca.saga` and the builtin `sys:seneca,cmd:saga` action are thin
// wrappers around `run_saga` and contain no rollback logic of their own.
//
// 1. WHAT to compensate: only steps whose forward action resolved
//    successfully (`status: 'succeeded'`). The step that failed is not
//    compensated by the orchestrator, and neither are steps that never ran.
// 2. ORDER: compensations run in reverse execution order, i.e. from the
//    highest succeeded index down to zero.
// 3. COMPENSATION FAILURE: a failing compensation is recorded on its step
//    and in `report.rollback.failed`, but the loop continues with every
//    earlier step. The original forward error stays `report.error`.
//
// Every run keeps all of its state in local variables and its own report;
// there is no module-level run state, so concurrent sagas cannot cross-talk.

export type SagaStepStatus =
  'pending' | 'executing' | 'succeeded' | 'failed' | 'skipped'

export type SagaCompensationStatus =
  'not_required' | 'pending' | 'executing' | 'succeeded' | 'failed' | 'skipped'

export type SagaRunStatus =
  | 'completed' // every forward step succeeded
  | 'failed' // a forward step failed and there was nothing to roll back
  | 'rolled_back' // a forward step failed and every compensation ran (or was skipped)
  | 'rollback_failed' // at least one compensation failed; the rest still ran

/** A JSON-friendly description of an error carried in a saga report. */
export interface SagaErrorInfo {
  name: string
  message: string
  code?: string
  package?: string
  seneca?: boolean
  details?: Record<string, any>
  stack?: string
}

export interface SagaCompensationReport {
  status: SagaCompensationStatus
  attempts: number
  startedAt?: string
  finishedAt?: string
  duration?: number
  /** Canonical description of the compensation message sent through the registry. */
  pattern?: string
  /** Result returned by the compensation action/function. */
  result?: any
  /** The original compensation error object (in-memory; see `errorDetail`). */
  error?: any
  errorDetail?: SagaErrorInfo
  /** Why the compensation was skipped, e.g. `not_defined`. */
  reason?: string
}

export interface SagaStepReport {
  index: number
  name: string
  status: SagaStepStatus
  startedAt?: string
  finishedAt?: string
  duration?: number
  /** Description of the forward message actually sent to the action registry. */
  pattern?: string
  /** The result returned by the forward action. */
  result?: any
  /** The original forward error object for a failed step. */
  error?: any
  errorDetail?: SagaErrorInfo
  compensation: SagaCompensationReport
}

export interface SagaRollbackFailure {
  index: number
  name: string
  errorDetail: SagaErrorInfo
}

export interface SagaRollbackSkipped {
  index: number
  name: string
  reason: string
}

export interface SagaRollbackReport {
  status: 'none' | 'completed' | 'failed'
  /** Step names in the order compensations were attempted (reverse order). */
  order: string[]
  /** Names whose compensation resolved successfully. */
  compensated: string[]
  /** Steps without a compensation definition. */
  skipped: SagaRollbackSkipped[]
  /** Compensation errors; rollback continued after each of these. */
  failed: SagaRollbackFailure[]
}

export interface SagaFailure {
  index: number
  name: string
  errorDetail: SagaErrorInfo
}

/** The full, per-run outcome of a saga. Always returned (never replaced by a bare failure). */
export interface SagaReport<TData = any> {
  sagaId: string
  name?: string | null
  /** True exactly when every forward step succeeded. */
  ok: boolean
  status: SagaRunStatus
  /** One record per table entry, in table order, including steps that never ran. */
  steps: SagaStepReport[]
  /** The original forward error that triggered the rollback, if any. */
  error?: any
  errorDetail?: SagaErrorInfo
  failure?: SagaFailure | null
  rollback: SagaRollbackReport
  startedAt: string
  finishedAt?: string
  duration?: number
  /** The shared `options.data` payload, echoed for correlation when provided. */
  data?: TData
}

/** A Seneca pattern string (Jsonic) or a message/pattern object. */
export type SagaMessage = string | Record<string, any>

/** Context handed to dynamic message builders and compensation functions. */
export interface SagaContext<TData = any> {
  sagaId: string
  index: number
  name: string
  /** The shared `options.data` value. */
  data: TData
  /** Results of succeeded forward steps, keyed by step name. */
  results: Record<string, any>
  /** The Seneca instance (or delegate) the saga is running on. */
  seneca: any
}

/** Builds the forward message from the results of earlier steps. */
export type SagaMessageBuilder<TData = any> = (
  ctx: SagaContext<TData>,
) => SagaMessage | Promise<SagaMessage>

/**
 * A compensation is either a message sent through the action registry, or a
 * function that performs the undo directly; its return value is recorded as
 * the compensation result. To send a registry message from a function
 * compensation, call `ctx.seneca.post(...)` yourself.
 */
export type SagaCompensationSpec<TData = any> =
  | SagaMessage
  | ((
      ctx: SagaContext<TData> & { result?: any; error?: any },
    ) => any | Promise<any>)

/** One entry of the step table. */
export interface SagaStepSpec<TData = any> {
  /** Unique step label used in the report and `results` map. Defaults to `step_<index>`. */
  name?: string
  /** Forward message sent via `seneca.post`. Any action registered the usual way works. */
  act?: SagaMessage
  /** Alias of `act`. */
  pattern?: SagaMessage
  /** Extra message properties merged into the forward message. */
  msg?: Record<string, any>
  /** Dynamically build the forward message (may read earlier `ctx.results`). */
  run?: SagaMessageBuilder<TData>
  /** Undo action: a registry message or a compensation function. */
  compensate?: SagaCompensationSpec<TData>
  /** Alias of `compensate`. */
  undo?: SagaCompensationSpec<TData>
}

export interface SagaOptions<TData = any> {
  /** Shared payload available to every builder/compensation and echoed in the report. */
  data?: TData
  /** Optional human-readable name for the saga run. */
  name?: string
  /** Override the generated saga id. */
  id?: string
  /**
   * When true, a failed saga rejects with a Seneca `saga_failed` /
   * `saga_rollback_failed` error that carries the full report on `err.report`.
   * Defaults to false: `saga()` resolves with the report in every case so the
   * caller always gets the step-by-step outcome and the original error.
   */
  throw?: boolean
}

function now_iso(): string {
  return new Date().toISOString()
}

function is_message(value: any): value is SagaMessage {
  return (
    'string' === typeof value ||
    (null != value && 'object' === typeof value && !Array.isArray(value))
  )
}

function describe_message(message: SagaMessage): string {
  if ('string' === typeof message) {
    return message
  }
  try {
    return jsonic_stringify(message)
  } catch {
    return String(message)
  }
}

/** Normalize any thrown value into a serializable error description. */
export function describe_saga_error(err: any): SagaErrorInfo {
  if (null == err) {
    return { name: 'Error', message: String(err) }
  }
  const info: SagaErrorInfo = {
    name: err.name || 'Error',
    message: err.message || String(err),
  }
  if (null != err.code) {
    info.code = String(err.code)
  }
  if (null != err.package) {
    info.package = err.package
  }
  if (true === err.seneca) {
    info.seneca = true
  }
  if (err.details && 'object' === typeof err.details) {
    info.details = err.details
  }
  if ('string' === typeof err.stack) {
    info.stack = err.stack
  }
  return info
}

function invalid_steps(message: string, details?: Record<string, any>): never {
  throw common_error('saga_invalid_steps', { message, ...(details || {}) })
}

/** Validate the step table up front so definition mistakes fail fast. */
function normalize_steps(steps: any): SagaStepSpec[] {
  if (!Array.isArray(steps) || 0 === steps.length) {
    invalid_steps('Saga step table must be a non-empty array.', {
      steps: Array.isArray(steps) ? '[]' : typeof steps,
    })
  }

  const names = new Set<string>()

  steps.forEach((raw: any, index: number) => {
    if (null == raw || 'object' !== typeof raw || Array.isArray(raw)) {
      throw common_error('saga_step_invalid', {
        index,
        message: 'step must be an object',
      })
    }

    const step = raw as SagaStepSpec

    if (null != step.name) {
      if ('string' !== typeof step.name || '' === step.name.trim()) {
        throw common_error('saga_step_invalid', {
          index,
          message: 'step name must be a non-empty string',
        })
      }
      if (names.has(step.name)) {
        throw common_error('saga_duplicate_step', {
          index,
          name: step.name,
        })
      }
      names.add(step.name)
    }

    if (null != step.run && 'function' !== typeof step.run) {
      throw common_error('saga_step_invalid', {
        index,
        message: 'run must be a function',
      })
    }

    const has_forward_builder = 'function' === typeof step.run
    const forward_spec = step.act !== undefined ? step.act : step.pattern
    const has_forward_message =
      is_message(forward_spec) &&
      !('string' === typeof forward_spec && '' === forward_spec.trim())

    if (!has_forward_builder && !has_forward_message) {
      throw common_error('saga_missing_action', {
        index,
        name: step.name || `step_${index}`,
      })
    }

    const compensation =
      step.compensate !== undefined ? step.compensate : step.undo
    if (
      null != compensation &&
      !is_message(compensation) &&
      'function' !== typeof compensation
    ) {
      throw common_error('saga_step_invalid', {
        index,
        name: step.name || `step_${index}`,
        message:
          'compensate must be a pattern string, message object, or function',
      })
    }

    if (
      null != step.msg &&
      ('object' !== typeof step.msg || Array.isArray(step.msg))
    ) {
      throw common_error('saga_step_invalid', {
        index,
        name: step.name || `step_${index}`,
        message: 'msg must be an object',
      })
    }
  })

  return steps as SagaStepSpec[]
}

function make_step_report(step: SagaStepSpec, index: number): SagaStepReport {
  return {
    index,
    name: step.name || `step_${index}`,
    status: 'pending',
    compensation: { status: 'not_required', attempts: 0 },
  }
}

/** Resolve the forward message for a step (builder or static spec). */
async function resolve_forward_message(
  step: SagaStepSpec,
  ctx: SagaContext,
): Promise<SagaMessage> {
  if ('function' === typeof step.run) {
    const built = await step.run(ctx)
    if (!is_message(built)) {
      throw common_error('saga_step_invalid', {
        index: ctx.index,
        name: ctx.name,
        message: 'run() must return a pattern string or a message object',
      })
    }
    return built
  }
  return (step.act !== undefined ? step.act : step.pattern) as SagaMessage
}

/** Send a message through the normal Seneca action registry. */
async function send_message(
  instance: any,
  message: SagaMessage,
  extra?: Record<string, any>,
): Promise<any> {
  return null != extra
    ? await instance.post(message, extra)
    : await instance.post(message)
}

/** Run one compensation: registry message or direct function. */
async function run_compensation(
  instance: any,
  spec: NonNullable<SagaStepSpec['compensate']>,
  ctx: SagaContext & { result?: any; error?: any },
): Promise<{ pattern?: string; result?: any }> {
  if ('function' === typeof spec) {
    const result = await spec(ctx)
    return { result }
  }
  const result = await instance.post(spec)
  return { pattern: describe_message(spec), result }
}

/**
 * Run a compensating step table on the given Seneca instance (or delegate).
 * Resolves with a {@link SagaReport}; it does not reject for business
 * failures unless `options.throw` is set.
 */
export async function run_saga<TData = any>(
  instance: any,
  raw_steps: SagaStepSpec<TData>[],
  options?: SagaOptions<TData>,
): Promise<SagaReport<TData>> {
  const opts = options || {}
  const steps = normalize_steps(raw_steps)
  const saga_id = opts.id || `saga_${Nid()}`
  const started_at = Date.now()
  const started_iso = now_iso()

  const report: SagaReport<TData> = {
    sagaId: saga_id,
    name: opts.name || null,
    ok: false,
    status: 'failed',
    steps: steps.map(make_step_report),
    rollback: {
      status: 'none',
      order: [],
      compensated: [],
      skipped: [],
      failed: [],
    },
    startedAt: started_iso,
    data: opts.data,
  }

  const results: Record<string, any> = {}
  const base_ctx: Omit<SagaContext<TData>, 'index' | 'name'> = {
    sagaId: saga_id,
    data: opts.data as TData,
    results,
    seneca: instance,
  }

  let failure: { index: number; name: string; error: any } | null = null

  // ---- Forward phase: table order, stop at the first failure. ----
  for (let index = 0; index < steps.length; index++) {
    const step_spec = steps[index]
    const step_report = report.steps[index]
    const ctx: SagaContext<TData> = {
      ...base_ctx,
      index,
      name: step_report.name,
    }

    step_report.status = 'executing'
    step_report.startedAt = now_iso()
    const step_started = Date.now()

    try {
      const message = await resolve_forward_message(step_spec, ctx)
      step_report.pattern = describe_message(message)
      const result = await send_message(instance, message, step_spec.msg)
      step_report.result = result
      step_report.status = 'succeeded'
      results[step_report.name] = result
    } catch (err: any) {
      step_report.status = 'failed'
      step_report.error = err
      step_report.errorDetail = describe_saga_error(err)
      failure = { index, name: step_report.name, error: err }
      report.error = err
      report.errorDetail = step_report.errorDetail
      report.failure = {
        index,
        name: step_report.name,
        errorDetail: step_report.errorDetail,
      }
      step_report.finishedAt = now_iso()
      step_report.duration = Date.now() - step_started
      break
    }

    step_report.finishedAt = now_iso()
    step_report.duration = Date.now() - step_started
  }

  // ---- Compensation phase: reverse of the SUCCEEDED steps only. ----
  const succeeded_reports = report.steps.filter(
    (step_report) => step_report.status === 'succeeded',
  )
  const rollback_order = [...succeeded_reports].reverse()

  if (failure) {
    // The compensation attempt order is the reverse of the successful run.
    report.rollback.order = rollback_order.map(
      (step_report) => step_report.name,
    )

    for (const step_report of rollback_order) {
      const step_spec = steps[step_report.index]
      const compensation_spec =
        step_spec.compensate !== undefined
          ? step_spec.compensate
          : step_spec.undo
      const compensation_report = step_report.compensation
      compensation_report.status = 'executing'
      compensation_report.attempts += 1
      compensation_report.startedAt = now_iso()
      const compensation_started = Date.now()

      if (null == compensation_spec) {
        compensation_report.status = 'skipped'
        compensation_report.reason = 'not_defined'
        compensation_report.finishedAt = now_iso()
        compensation_report.duration = Date.now() - compensation_started
        report.rollback.skipped.push({
          index: step_report.index,
          name: step_report.name,
          reason: 'not_defined',
        })
        continue
      }

      try {
        const comp_ctx: SagaContext<TData> & { result?: any; error?: any } = {
          ...base_ctx,
          index: step_report.index,
          name: step_report.name,
          result: step_report.result,
          error: failure.error,
        }
        const comp_out = await run_compensation(
          instance,
          compensation_spec,
          comp_ctx,
        )
        compensation_report.status = 'succeeded'
        compensation_report.result = comp_out.result
        if (comp_out.pattern) {
          compensation_report.pattern = comp_out.pattern
        }
        report.rollback.compensated.push(step_report.name)
      } catch (comp_err: any) {
        // Record the compensation failure and KEEP going with earlier steps.
        compensation_report.status = 'failed'
        compensation_report.error = comp_err
        compensation_report.errorDetail = describe_saga_error(comp_err)
        report.rollback.failed.push({
          index: step_report.index,
          name: step_report.name,
          errorDetail: describe_saga_error(comp_err),
        })
      }

      compensation_report.finishedAt = now_iso()
      compensation_report.duration = Date.now() - compensation_started
    }

    report.ok = false
    if (report.rollback.failed.length > 0) {
      // At least one compensation broke; every earlier step was still attempted.
      report.rollback.status = 'failed'
      report.status = 'rollback_failed'
    } else if (rollback_order.length > 0) {
      // Every completed step had a compensation that succeeded (or was skipped).
      report.rollback.status = 'completed'
      report.status = 'rolled_back'
    } else {
      // The first step failed (or no step had succeeded): nothing to undo.
      report.rollback.status = 'none'
      report.status = 'failed'
    }
  } else {
    report.ok = true
    report.status = 'completed'
    report.rollback.status = 'none'
  }

  report.finishedAt = now_iso()
  report.duration = Date.now() - started_at

  if (opts.throw && !report.ok) {
    const code =
      report.status === 'rollback_failed'
        ? 'saga_rollback_failed'
        : 'saga_failed'
    const saga_error = common_error(code, {
      sagaId: saga_id,
      status: report.status,
      name: report.failure?.name || opts.name || null,
      index: report.failure?.index ?? null,
      message: report.errorDetail?.message || 'saga failed',
      rollback_failed_count: report.rollback.failed.length,
    })
    ;(saga_error as any).report = report
    throw saga_error
  }

  return report
}

/** Instance method: `seneca.saga(steps, options)`. `this` is the instance/delegate. */
export function saga_api<TData = any>(
  this: any,
  steps: SagaStepSpec<TData>[],
  options?: SagaOptions<TData>,
): Promise<SagaReport<TData>> {
  return run_saga<TData>(this, steps, options)
}

export const Saga = {
  run: run_saga,
  api: saga_api,
  describe_error: describe_saga_error,
}

export default Saga
