# Saga: compensating step tables

A saga runs an ordered table of actions as one business operation (for
example `deduct inventory` then `charge payment`). Every forward step is
an ordinary Seneca action: the saga sends its message through the normal
action registry with `seneca.post`, so actions registered with `seneca.add`,
`seneca.message`, or by any plugin work unchanged — no action has to be
rewritten or wrapped.

If a forward step fails, the steps that already succeeded are undone in
reverse order through their compensations. If a compensation itself fails,
that failure is recorded and the remaining compensations still run. The
returned report lists every step, its result or error, and the original
failure, so a caller never has to guess what happened.

The orchestration lives in one place (`lib/saga.ts`); `seneca.saga` and the
built-in `sys:seneca,cmd:saga` action are thin entry points over the same
engine. Each run keeps its own state and report, so concurrent sagas (such
as concurrent orders) cannot share or swap errors.

## Quick example: the order line

```js
const Seneca = require('seneca')

const seneca = Seneca({ legacy: false })

// Existing actions, registered the usual way.
seneca.add('role:inventory,cmd:deduct', function (msg, reply) {
  stock[msg.sku] -= msg.qty
  reply(null, { reservationId: 'res-1' })
})

seneca.add('role:inventory,cmd:restore', function (msg, reply) {
  stock[msg.sku] += msg.qty
  reply(null, { restored: true })
})

seneca.message('role:payment,cmd:charge', async function (msg) {
  throw Object.assign(new Error('payment gateway down'), {
    code: 'payment_failed',
  })
})

seneca.message('role:payment,cmd:refund', async function () {
  return { refunded: true }
})

const report = await seneca.saga([
  {
    name: 'deduct-inventory',
    act: { role: 'inventory', cmd: 'deduct', sku: 'SKU-1', qty: 1 },
    compensate: { role: 'inventory', cmd: 'restore', sku: 'SKU-1', qty: 1 },
  },
  {
    name: 'charge-payment',
    // A builder can read results of earlier steps.
    run: (ctx) => ({
      role: 'payment',
      cmd: 'charge',
      reservationId: ctx.results['deduct-inventory'].reservationId,
    }),
    compensate: { role: 'payment', cmd: 'refund' },
  },
])

if (report.ok) {
  console.log('order completed', report.steps.map((s) => s.result))
} else {
  // report.status is 'rolled_back' or 'rollback_failed'.
  console.log(report.status, report.error.code, report.error.message)
  console.log(report.rollback.order) // ['deduct-inventory']
}
```

When the payment fails, the call sequence is
`deduct` → `charge` → `restore`: the inventory deduction is compensated
and the stock is available again. The original `payment_failed` error is
kept as `report.error`.

## The three rules

These are the only rollback semantics, implemented once in `run_saga`:

1. **What to compensate.** Only steps whose forward action resolved
   successfully (`step.status === 'succeeded'`) are compensated. The
   failed step and steps that never ran are not compensated by the
   orchestrator (even if the failed step declares a `compensate`).
2. **In what order.** Compensations run in reverse execution order, from
   the highest succeeded index down to zero. `report.rollback.order` lists
   the step names in that attempt order.
3. **What if a compensation fails.** The compensation error is stored on
   that step's `compensation.error` / `errorDetail` and appended to
   `report.rollback.failed`; the loop then continues with every earlier
   step. The run ends as `rollback_failed` when at least one compensation
   failed, while the original forward error remains `report.error`.

A step without a `compensate` is recorded as `compensation.status:
'skipped'` (`reason: 'not_defined'`) and does not stop the rollback.

## `seneca.saga(steps, [options])`

Returns a `Promise<SagaReport>`. By default the promise **resolves with the
report for both success and business failure**; definition errors (an
invalid step table) reject with a Seneca error whose code is one of
`saga_invalid_steps`, `saga_step_invalid`, `saga_duplicate_step`, or
`saga_missing_action`. Pass `{ throw: true }` to instead reject on a failed
run with a `saga_failed` / `saga_rollback_failed` Seneca error that carries
the full report on `err.report`.

### Step table entries

| Field | Required | Meaning |
| ----- | -------- | ------- |
| `name` | no | Unique label used in the report and `ctx.results`. Defaults to `step_<index>`. Duplicate names are rejected. |
| `act` | one of `act`/`pattern`/`run` | Forward message: a Jsonic string (`'role:x,cmd:do'`) or a message/pattern object. Sent via `seneca.post`. |
| `pattern` | one of `act`/`pattern`/`run` | Alias of `act`. |
| `msg` | no | Extra message properties merged into the forward message. |
| `run` | one of `act`/`pattern`/`run` | `(ctx) => message | Promise<message>` builder for the forward message, so later steps can use earlier results. |
| `compensate` | no | Undo for the step: a registry message (string/object) sent via `seneca.post`, or `(ctx) => any | Promise<any>` function. |
| `undo` | no | Alias of `compensate`. |

The builder/compensation context is:

```ts
interface SagaContext<TData = any> {
  sagaId: string
  index: number
  name: string
  data: TData            // options.data
  results: Record<string, any> // succeeded forward results, keyed by step name
  seneca: any            // the instance/delegate the saga runs on
}
```

A function compensation receives the same context plus `result` (the forward
result) and `error` (the original forward failure). Its return value is
recorded as `compensation.result`. To invoke another registered action
from a function compensation, call `ctx.seneca.post(...)`.

### Options

| Option | Meaning |
| ------ | ------- |
| `data` | Shared payload passed to builders/compensations and echoed as `report.data`. |
| `name` | Optional human-readable saga name. |
| `id` | Override the generated `saga_<nid>` id (`report.sagaId`). |
| `throw` | When true, a failed run rejects with a report-bearing Seneca error. Default `false`. |

## Report shape

```ts
interface SagaReport<TData = any> {
  sagaId: string
  name?: string | null
  ok: boolean                 // true only when every forward step succeeded
  status: 'completed'         // all forward steps succeeded
                            // 'failed'            first/current step failed, nothing to undo
                            // 'rolled_back'      forward failed; all compensations succeeded/skipped
                            // 'rollback_failed'  one or more compensations failed; rest still ran
  steps: SagaStepReport[]    // one record per table entry, in table order
  error?: Error              // the ORIGINAL forward error object
  errorDetail?: SagaErrorInfo // serializable { name, message, code, details, stack }
  failure?: { index: number; name: string; errorDetail: SagaErrorInfo } | null
  rollback: {
    status: 'none' | 'completed' | 'failed'
    order: string[]          // step names in compensation attempt order (reverse)
    compensated: string[]    // names whose compensation resolved
    skipped: Array<{ index: number; name: string; reason: string }>
    failed: Array<{ index: number; name: string; errorDetail: SagaErrorInfo }>
  }
  startedAt: string
  finishedAt?: string
  duration?: number
  data?: TData
}

interface SagaStepReport {
  index: number
  name: string
  status: 'pending' | 'executing' | 'succeeded' | 'failed'
  startedAt?: string
  finishedAt?: string
  duration?: number
  pattern?: string           // description of the forward message sent
  result?: any               // forward action result
  error?: Error              // original forward error (for the failed step)
  errorDetail?: SagaErrorInfo
  compensation: {
    status: 'not_required' | 'executing' | 'succeeded' | 'failed' | 'skipped'
    attempts: number
    startedAt?: string
    finishedAt?: string
    duration?: number
    pattern?: string
    result?: any
    error?: Error            // original compensation error
    errorDetail?: SagaErrorInfo
    reason?: string
  }
}
```

The report is plain data plus the original error objects; `JSON.stringify`
works and carries `errorDetail` / `compensation.errorDetail` with the
message and code.

## Calling the saga as an action

The same engine is registered as the builtin action
`sys:seneca,cmd:saga`, so a step table can be submitted through the normal
message path (including transport plugins):

```js
const report = await seneca.post('sys:seneca,cmd:saga', {
  steps: [
    { name: 'a', act: { role: 'x', cmd: 'do' }, compensate: { role: 'x', cmd: 'undo' } },
    { name: 'b', act: { role: 'y', cmd: 'do' } },
  ],
  options: { name: 'remote-order' },
})
```

## Concurrency

Each `saga()` call creates its own report, result map, and rollback list as
local variables. The only shared object is the Seneca instance and its
action router, which already handles concurrent messages. Running many
orders at once therefore keeps each order's steps, results, and errors
bound to that order's `sagaId` and report.

## Scope and operational notes

- The saga is an in-process orchestrator over local (or transported)
  actions; it does not persist the step table or retry compensations. For
  long-running, crash-recoverable workflows, persist `report` (and the
  step table) and drive retries from `report.rollback.failed`.
- Compensations should be idempotent: a compensation that times out may
  have taken effect even though the orchestrator recorded it as failed.
- The default Seneca action timeout applies to each step message; a whole
  saga's wall time is the sum of its steps plus compensations.
- TypeScript consumers get `Seneca.SagaReport`, `Seneca.SagaStepSpec`,
  `Seneca.SagaOptions`, and the typed `seneca.saga<TData>()` method.

See [Error codes](error-codes.md) for `saga_*` codes and
[API: act/post](api.md#post) for the message semantics every step uses.
