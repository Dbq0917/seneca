/* Copyright © 2026 Richard Rodger and other contributors, MIT License. */
'use strict'

const assert = require('node:assert/strict')
const { describe, it } = require('node:test')

const Seneca = require('..')

function makeSeneca() {
  return Seneca({ legacy: false, log: 'silent' })
}

describe('saga', function () {
  it('runs every step in table order and records each result', async function () {
    const order = []
    const s = makeSeneca()

    s.add('role:step,cmd:one', function (msg, reply) {
      order.push('one')
      reply(null, { n: 1 })
    })
    s.message('role:step,cmd:two', async function () {
      order.push('two')
      return { n: 2 }
    })
    s.add('role:step,cmd:three', function (msg, reply) {
      order.push('three')
      reply(null, { n: msg.x })
    })

    const report = await s.saga([
      { name: 'one', act: 'role:step,cmd:one' },
      { name: 'two', act: { role: 'step', cmd: 'two' } },
      { name: 'three', act: 'role:step,cmd:three,x:42' },
    ])

    assert.equal(report.status, 'completed')
    assert.equal(report.ok, true)
    assert.match(report.sagaId, /^saga_/)
    assert.ok(report.startedAt)
    assert.ok(report.finishedAt)
    assert.ok(report.duration >= 0)
    assert.deepEqual(order, ['one', 'two', 'three'])
    assert.deepEqual(
      report.steps.map((step) => step.status),
      ['succeeded', 'succeeded', 'succeeded'],
    )
    assert.deepEqual(
      report.steps.map((step) => step.result),
      [{ n: 1 }, { n: 2 }, { n: 42 }],
    )
    assert.deepEqual(
      report.steps.map((step) => step.pattern),
      ['role:step,cmd:one', '{role:step,cmd:two}', 'role:step,cmd:three,x:42'],
    )
    assert.equal(report.rollback.status, 'none')
    assert.deepEqual(report.rollback.order, [])
    for (const step of report.steps) {
      assert.equal(step.compensation.status, 'not_required')
    }
  })

  it('order line: deduct inventory then charge payment, and restores stock after payment fails', async function () {
    const events = []
    const stock = { SKU1: 1 }
    let paymentError
    const s = makeSeneca()

    s.add('role:inventory,cmd:deduct', function (msg, reply) {
      events.push('deduct')
      stock[msg.sku] -= msg.qty
      reply(null, { reservationId: 'RSV-1' })
    })
    s.add('role:inventory,cmd:restore', function (msg, reply) {
      events.push('restore')
      stock[msg.sku] += msg.qty
      reply(null, { restored: true })
    })
    s.message('role:payment,cmd:charge', async function (msg) {
      events.push('charge:' + msg.reservationId)
      paymentError = Object.assign(new Error('payment gateway rejected'), {
        code: 'payment_failed',
      })
      throw paymentError
    })
    s.message('role:payment,cmd:refund', async function () {
      events.push('refund')
      return { refunded: true }
    })

    const report = await s.saga(
      [
        {
          name: 'deduct-inventory',
          act: { role: 'inventory', cmd: 'deduct', sku: 'SKU1', qty: 1 },
          compensate: {
            role: 'inventory',
            cmd: 'restore',
            sku: 'SKU1',
            qty: 1,
          },
        },
        {
          // The failing step declares a compensation too; it must NOT run,
          // because only steps that actually succeeded are rolled back.
          name: 'charge-payment',
          run: (ctx) => ({
            role: 'payment',
            cmd: 'charge',
            reservationId: ctx.results['deduct-inventory'].reservationId,
          }),
          compensate: { role: 'payment', cmd: 'refund' },
        },
      ],
      { name: 'order-1', id: 'saga-order-1' },
    )

    assert.equal(report.sagaId, 'saga-order-1')
    assert.equal(report.status, 'rolled_back')
    assert.equal(report.ok, false)
    // Forward order, then the single completed step undone in reverse.
    assert.deepEqual(events, ['deduct', 'charge:RSV-1', 'restore'])
    assert.equal(stock.SKU1, 1)

    // The original error is preserved as the same object and in serializable form.
    assert.equal(report.error, paymentError)
    assert.equal(report.error.code, 'payment_failed')
    assert.equal(report.error.message, 'payment gateway rejected')
    assert.equal(report.errorDetail.code, 'payment_failed')
    assert.match(report.errorDetail.message, /payment gateway rejected/)
    assert.equal(report.failure.index, 1)
    assert.equal(report.failure.name, 'charge-payment')

    const [deduct, charge] = report.steps
    assert.equal(deduct.status, 'succeeded')
    assert.deepEqual(deduct.result, { reservationId: 'RSV-1' })
    assert.equal(deduct.compensation.status, 'succeeded')
    assert.deepEqual(deduct.compensation.result, { restored: true })
    assert.equal(charge.status, 'failed')
    assert.equal(charge.error, paymentError)
    assert.equal(charge.compensation.status, 'not_required')

    assert.deepEqual(report.rollback.order, ['deduct-inventory'])
    assert.deepEqual(report.rollback.compensated, ['deduct-inventory'])
    assert.deepEqual(report.rollback.failed, [])
    assert.deepEqual(report.rollback.skipped, [])

    const json = JSON.stringify(report)
    assert.match(json, /payment gateway rejected/)
    assert.equal(JSON.parse(json).failure.name, 'charge-payment')
  })

  it('compensates all completed steps in reverse execution order', async function () {
    const calls = []
    const s = makeSeneca()

    for (const name of ['a', 'b', 'c', 'd']) {
      s.add('role:flow,cmd:do', function (msg, reply) {
        calls.push('do-' + msg.step)
        reply(null, { step: msg.step })
      })
      s.add('role:flow,cmd:undo', function (msg, reply) {
        calls.push('undo-' + msg.step)
        reply(null, { undone: msg.step })
      })
    }
    s.add('role:flow,cmd:fail', function (msg, reply) {
      calls.push('fail')
      reply(new Error('forward failure at d'))
    })

    const report = await s.saga([
      {
        name: 'a',
        act: { role: 'flow', cmd: 'do', step: 'a' },
        compensate: { role: 'flow', cmd: 'undo', step: 'a' },
      },
      {
        name: 'b',
        act: { role: 'flow', cmd: 'do', step: 'b' },
        compensate: { role: 'flow', cmd: 'undo', step: 'b' },
      },
      {
        name: 'c',
        act: { role: 'flow', cmd: 'do', step: 'c' },
        compensate: { role: 'flow', cmd: 'undo', step: 'c' },
      },
      { name: 'd', act: { role: 'flow', cmd: 'fail' } },
    ])

    assert.equal(report.status, 'rolled_back')
    assert.deepEqual(calls, [
      'do-a',
      'do-b',
      'do-c',
      'fail',
      'undo-c',
      'undo-b',
      'undo-a',
    ])
    assert.deepEqual(report.rollback.order, ['c', 'b', 'a'])
    assert.deepEqual(report.rollback.compensated, ['c', 'b', 'a'])
    assert.deepEqual(report.rollback.failed, [])
    assert.equal(report.error.message, 'forward failure at d')
  })

  it('keeps compensating earlier steps when a compensation fails', async function () {
    const calls = []
    const s = makeSeneca()

    s.add('role:flow,cmd:do', function (msg, reply) {
      calls.push('do-' + msg.step)
      reply(null, { step: msg.step })
    })
    s.add('role:flow,cmd:undo', function (msg, reply) {
      calls.push('undo-' + msg.step)
      if (msg.fail) {
        reply(
          Object.assign(new Error('undo failed: ' + msg.step), {
            code: 'undo_failed',
          }),
        )
      } else {
        reply(null, { undone: msg.step })
      }
    })
    s.add('role:flow,cmd:fail', function (msg, reply) {
      calls.push('fail')
      reply(
        Object.assign(new Error('forward boom at d'), {
          code: 'forward_failed',
        }),
      )
    })

    const report = await s.saga([
      {
        name: 'a',
        act: { role: 'flow', cmd: 'do', step: 'a' },
        compensate: { role: 'flow', cmd: 'undo', step: 'a', fail: true },
      },
      {
        name: 'b',
        act: { role: 'flow', cmd: 'do', step: 'b' },
        compensate: { role: 'flow', cmd: 'undo', step: 'b' },
      },
      {
        name: 'c',
        act: { role: 'flow', cmd: 'do', step: 'c' },
        compensate: { role: 'flow', cmd: 'undo', step: 'c', fail: true },
      },
      { name: 'd', act: { role: 'flow', cmd: 'fail' } },
    ])

    assert.equal(report.status, 'rollback_failed')
    assert.equal(report.ok, false)
    // Rollback starts at c (fails), still runs b (succeeds), then a (fails).
    assert.deepEqual(calls, [
      'do-a',
      'do-b',
      'do-c',
      'fail',
      'undo-c',
      'undo-b',
      'undo-a',
    ])
    assert.deepEqual(report.rollback.order, ['c', 'b', 'a'])
    assert.deepEqual(report.rollback.compensated, ['b'])
    assert.deepEqual(
      report.rollback.failed.map((item) => item.name),
      ['c', 'a'],
    )
    assert.equal(report.rollback.failed[0].errorDetail.code, 'undo_failed')
    assert.equal(
      report.rollback.failed[0].errorDetail.message,
      'undo failed: c',
    )
    assert.equal(
      report.rollback.failed[1].errorDetail.message,
      'undo failed: a',
    )

    // The original forward error is not replaced by compensation errors.
    assert.equal(report.error.code, 'forward_failed')
    assert.equal(report.error.message, 'forward boom at d')
    assert.equal(report.failure.name, 'd')

    assert.equal(report.steps[2].compensation.status, 'failed')
    assert.equal(report.steps[2].compensation.error.message, 'undo failed: c')
    assert.equal(report.steps[1].compensation.status, 'succeeded')
    assert.equal(report.steps[0].compensation.status, 'failed')
    assert.equal(report.steps[0].compensation.error.message, 'undo failed: a')
  })

  it('does not roll anything back when the first step fails', async function () {
    const calls = []
    const s = makeSeneca()

    s.add('role:first,cmd:do', function (msg, reply) {
      calls.push('do-a')
      reply(new Error('first step broke'))
    })
    s.add('role:first,cmd:undo', function (msg, reply) {
      calls.push('undo-a')
      reply(null, { ok: true })
    })
    s.add('role:next,cmd:do', function (msg, reply) {
      calls.push('do-b')
      reply(null, { ok: true })
    })

    const report = await s.saga([
      {
        name: 'a',
        act: { role: 'first', cmd: 'do' },
        compensate: { role: 'first', cmd: 'undo' },
      },
      { name: 'b', act: { role: 'next', cmd: 'do' } },
    ])

    assert.equal(report.status, 'failed')
    assert.equal(report.ok, false)
    assert.deepEqual(calls, ['do-a'])
    assert.equal(report.rollback.status, 'none')
    assert.deepEqual(report.rollback.order, [])
    assert.equal(report.error.message, 'first step broke')
    assert.equal(report.steps[0].status, 'failed')
    assert.equal(report.steps[0].compensation.status, 'not_required')
    assert.equal(report.steps[1].status, 'pending')
  })

  it('records steps without compensation as skipped and continues', async function () {
    const calls = []
    const s = makeSeneca()

    s.add('role:no,cmd:do', function (msg, reply) {
      calls.push('do-a')
      reply(null, { ok: true })
    })
    s.add('role:yes,cmd:do', function (msg, reply) {
      calls.push('do-b')
      reply(null, { ok: true })
    })
    s.add('role:yes,cmd:undo', function (msg, reply) {
      calls.push('undo-b')
      reply(null, { ok: true })
    })
    s.add('role:stop,cmd:fail', function (msg, reply) {
      calls.push('fail-c')
      reply(new Error('c failed'))
    })

    const report = await s.saga([
      { name: 'a-no-undo', act: { role: 'no', cmd: 'do' } },
      {
        name: 'b-with-undo',
        act: { role: 'yes', cmd: 'do' },
        compensate: { role: 'yes', cmd: 'undo' },
      },
      { name: 'c-fails', act: { role: 'stop', cmd: 'fail' } },
    ])

    assert.equal(report.status, 'rolled_back')
    assert.deepEqual(calls, ['do-a', 'do-b', 'fail-c', 'undo-b'])
    assert.deepEqual(report.rollback.order, ['b-with-undo', 'a-no-undo'])
    assert.deepEqual(report.rollback.compensated, ['b-with-undo'])
    assert.deepEqual(report.rollback.skipped, [
      { index: 0, name: 'a-no-undo', reason: 'not_defined' },
    ])
    assert.equal(report.steps[0].compensation.status, 'skipped')
    assert.equal(report.steps[0].compensation.reason, 'not_defined')
    assert.equal(report.steps[1].compensation.status, 'succeeded')
  })

  it('isolates concurrent orders so failures and rollbacks never cross-talk', async function () {
    const s = makeSeneca()
    const orders = new Map()

    function orderState(orderId) {
      if (!orders.has(orderId)) {
        orders.set(orderId, {
          stock: 10,
          deducts: 0,
          restores: 0,
          refunds: 0,
          events: [],
        })
      }
      return orders.get(orderId)
    }

    s.add('role:order,cmd:deduct', function (msg, reply) {
      const state = orderState(msg.orderId)
      state.deducts++
      state.stock -= msg.qty
      state.events.push('deduct')
      setImmediate(() => reply(null, { stock: state.stock }))
    })
    s.add('role:order,cmd:restore', function (msg, reply) {
      const state = orderState(msg.orderId)
      state.restores++
      state.stock += msg.qty
      state.events.push('restore')
      setImmediate(() => reply(null, { stock: state.stock }))
    })
    s.add('role:order,cmd:refund', function (msg, reply) {
      orderState(msg.orderId).refunds++
      reply(null, { refunded: true })
    })
    s.message('role:order,cmd:charge', async function (msg) {
      const state = orderState(msg.orderId)
      state.events.push('charge')
      await new Promise((resolve) => setImmediate(resolve))
      if (msg.fail) {
        throw Object.assign(new Error('charge failed for ' + msg.orderId), {
          code: 'charge_failed',
        })
      }
      return { charged: true }
    })

    const count = 24
    const reports = await Promise.all(
      Array.from({ length: count }, (_, index) => {
        const orderId = 'ORD' + String(index).padStart(2, '0') + 'X'
        orderState(orderId)
        const failed = index % 2 === 0
        return s.saga(
          [
            {
              name: 'deduct',
              act: { role: 'order', cmd: 'deduct', orderId, qty: 1 },
              compensate: { role: 'order', cmd: 'restore', orderId, qty: 1 },
            },
            {
              name: 'charge',
              act: { role: 'order', cmd: 'charge', orderId, fail: failed },
              compensate: { role: 'order', cmd: 'refund', orderId },
            },
          ],
          { id: 'saga-' + orderId },
        )
      }),
    )

    assert.equal(reports.length, count)

    for (let index = 0; index < count; index++) {
      const orderId = 'ORD' + String(index).padStart(2, '0') + 'X'
      const failed = index % 2 === 0
      const report = reports[index]
      const state = orders.get(orderId)

      assert.equal(report.sagaId, 'saga-' + orderId)
      assert.equal(report.steps.length, 2)

      if (failed) {
        assert.equal(report.status, 'rolled_back')
        assert.equal(report.error.code, 'charge_failed')
        // Exact message binding proves this report's error belongs to this order.
        assert.equal(report.error.message, 'charge failed for ' + orderId)
        assert.deepEqual(report.rollback.compensated, ['deduct'])
        assert.deepEqual(state.events, ['deduct', 'charge', 'restore'])
        assert.equal(state.stock, 10)
        assert.equal(state.deducts, 1)
        assert.equal(state.restores, 1)
        // The failing charge step's own compensation must not run.
        assert.equal(state.refunds, 0)
      } else {
        assert.equal(report.status, 'completed')
        assert.equal(report.ok, true)
        assert.deepEqual(state.events, ['deduct', 'charge'])
        assert.equal(state.stock, 9)
        assert.equal(state.deducts, 1)
        assert.equal(state.restores, 0)
        assert.equal(state.refunds, 0)
      }

      // No report may carry another order's identifier in its original error.
      for (let other = 0; other < count; other++) {
        if (other === index) continue
        const otherId = 'ORD' + String(other).padStart(2, '0') + 'X'
        assert.ok(
          !String(
            (report.errorDetail && report.errorDetail.message) || '',
          ).includes(otherId),
          'report for ' + orderId + ' leaked ' + otherId,
        )
      }
    }
  })

  it('chains actions registered by plugins and the usual add/message styles unchanged', async function () {
    const events = []

    // Function plugin in the standard definition style: this.add inside.
    function inventoryPlugin(options) {
      this.add('role:inv,cmd:reserve', function (msg, reply) {
        events.push('reserve')
        reply(null, { id: 'INV-1' })
      })
      this.add('role:inv,cmd:release', function (msg, reply) {
        events.push('release')
        reply(null, { ok: true })
      })
    }
    inventoryPlugin.defaults = { stock: 1 }

    // Object plugin form with a define function and async message actions.
    const paymentPlugin = {
      name: 'payment-saga-demo',
      define() {
        this.message('role:pay,cmd:charge', async function (msg) {
          events.push('charge:' + msg.amount)
          if (msg.amount > 100) {
            throw Object.assign(new Error('charge limit exceeded'), {
              code: 'limit_exceeded',
            })
          }
          return { id: 'PAY-1' }
        })
        this.message('role:pay,cmd:refund', async function () {
          events.push('refund')
          return { ok: true }
        })
      },
    }

    const s = makeSeneca()
    s.use(inventoryPlugin)
    s.use(paymentPlugin)
    await s.ready()

    assert.ok(s.has('role:inv,cmd:reserve'))
    assert.ok(s.has('role:inv,cmd:release'))
    assert.ok(s.has('role:pay,cmd:charge'))

    const report = await s.saga([
      {
        name: 'reserve',
        act: { role: 'inv', cmd: 'reserve' },
        compensate: { role: 'inv', cmd: 'release' },
      },
      {
        name: 'charge',
        act: { role: 'pay', cmd: 'charge', amount: 200 },
        compensate: { role: 'pay', cmd: 'refund' },
      },
    ])

    assert.equal(report.status, 'rolled_back')
    assert.deepEqual(events, ['reserve', 'charge:200', 'release'])
    assert.equal(report.error.code, 'limit_exceeded')
    assert.equal(report.steps[0].result.id, 'INV-1')
    assert.equal(report.steps[0].compensation.status, 'succeeded')
  })

  it('passes prior results and shared data to dynamic message builders', async function () {
    const seen = []
    const s = makeSeneca()

    s.add('role:inv,cmd:reserve', function (msg, reply) {
      reply(null, { reservationId: 'RSV-' + msg.sku })
    })
    s.add('role:pay,cmd:charge', function (msg, reply) {
      seen.push(msg)
      reply(null, { charged: msg.reservationId })
    })

    const report = await s.saga(
      [
        { name: 'reserve', act: { role: 'inv', cmd: 'reserve', sku: 'SKU9' } },
        {
          name: 'charge',
          run: (ctx) => ({
            role: 'pay',
            cmd: 'charge',
            reservationId: ctx.results.reserve.reservationId,
            orderId: ctx.data.orderId,
          }),
        },
      ],
      { data: { orderId: 'O-7' } },
    )

    assert.equal(report.status, 'completed')
    assert.equal(seen[0].reservationId, 'RSV-SKU9')
    assert.equal(seen[0].orderId, 'O-7')
    assert.deepEqual(report.data, { orderId: 'O-7' })
    assert.equal(report.steps[1].result.charged, 'RSV-SKU9')
  })

  it('supports function compensations with result and original-error context', async function () {
    const undoContexts = []
    const s = makeSeneca()

    s.add('role:a,cmd:do', function (msg, reply) {
      reply(null, { token: 'T1' })
    })
    s.add('role:b,cmd:fail', function (msg, reply) {
      reply(new Error('b-boom'))
    })
    s.add('role:registry,cmd:undo', function (msg, reply) {
      reply(null, { via: 'registry' })
    })

    const report = await s.saga([
      {
        name: 'a',
        act: { role: 'a', cmd: 'do' },
        compensate: async (ctx) => {
          undoContexts.push({
            name: ctx.name,
            result: ctx.result,
            errorMessage: ctx.error && ctx.error.message,
          })
          // A function compensation can still drive a registry action.
          return await ctx.seneca.post({ role: 'registry', cmd: 'undo' })
        },
      },
      { name: 'b', act: { role: 'b', cmd: 'fail' } },
    ])

    assert.equal(report.status, 'rolled_back')
    assert.deepEqual(undoContexts, [
      { name: 'a', result: { token: 'T1' }, errorMessage: 'b-boom' },
    ])
    assert.equal(report.steps[0].compensation.status, 'succeeded')
    assert.deepEqual(report.steps[0].compensation.result, { via: 'registry' })
    assert.equal(report.steps[0].compensation.pattern, undefined)
  })

  it('is reachable as the registered sys:seneca,cmd:saga action', async function () {
    const calls = []
    const s = makeSeneca()

    s.add('role:sysflow,cmd:do', function (msg, reply) {
      calls.push('do')
      reply(null, { ok: true })
    })
    s.add('role:sysflow,cmd:undo', function (msg, reply) {
      calls.push('undo')
      reply(null, { ok: true })
    })
    s.add('role:sysflow,cmd:fail', function (msg, reply) {
      calls.push('fail')
      reply(new Error('via action'))
    })

    assert.equal(s.has('sys:seneca,cmd:saga'), true)

    const steps = [
      {
        name: 'a',
        act: { role: 'sysflow', cmd: 'do' },
        compensate: { role: 'sysflow', cmd: 'undo' },
      },
      { name: 'b', act: { role: 'sysflow', cmd: 'fail' } },
    ]

    const viaPost = await s.post('sys:seneca,cmd:saga', { steps })
    assert.equal(viaPost.status, 'rolled_back')
    assert.deepEqual(calls, ['do', 'fail', 'undo'])

    const viaAct = await new Promise((resolve, reject) => {
      s.act('sys:seneca,cmd:saga', { steps }, (err, out) =>
        err ? reject(err) : resolve(out),
      )
    })
    assert.equal(viaAct.status, 'rolled_back')
    assert.equal(viaAct.steps.length, 2)
  })

  it('runs on a delegate and inherits the saga method', async function () {
    const s = makeSeneca()
    s.add('role:delegated,cmd:do', function (msg, reply) {
      reply(null, { tenant: msg.tenant })
    })

    const delegate = s.delegate({ tenant: 'tenant-42' })
    assert.equal(typeof delegate.saga, 'function')

    const report = await delegate.saga([
      { name: 'a', act: { role: 'delegated', cmd: 'do' } },
    ])

    assert.equal(report.status, 'completed')
    assert.deepEqual(report.steps[0].result, { tenant: 'tenant-42' })
  })

  it('validates the step table and reports definition errors', async function () {
    const s = makeSeneca()

    await assert.rejects(
      () => s.saga([]),
      (err) => err.code === 'saga_invalid_steps',
    )
    await assert.rejects(
      () => s.saga(null),
      (err) => err.code === 'saga_invalid_steps',
    )
    await assert.rejects(
      () => s.saga({}),
      (err) => err.code === 'saga_invalid_steps',
    )
    await assert.rejects(
      () => s.saga([{ name: 'no-action' }]),
      (err) => err.code === 'saga_missing_action',
    )
    await assert.rejects(
      () =>
        s.saga([
          { name: 'dup', act: { role: 'a', cmd: '1' } },
          { name: 'dup', act: { role: 'b', cmd: '2' } },
        ]),
      (err) => err.code === 'saga_duplicate_step',
    )
    await assert.rejects(
      () =>
        s.saga([
          { name: 'bad-comp', act: { role: 'a', cmd: '1' }, compensate: 42 },
        ]),
      (err) => err.code === 'saga_step_invalid',
    )
    await assert.rejects(
      () => s.saga([{ name: 'bad-run', run: 7 }]),
      (err) => err.code === 'saga_step_invalid',
    )
  })

  it('can reject with a report-bearing error when throw is set', async function () {
    const s = makeSeneca()
    s.add('role:throw,cmd:fail', function (msg, reply) {
      reply(new Error('throw-option failure'))
    })

    await assert.rejects(
      () =>
        s.saga([{ name: 'a', act: { role: 'throw', cmd: 'fail' } }], {
          throw: true,
        }),
      (err) => {
        assert.equal(err.code, 'saga_failed')
        assert.ok(err.report)
        assert.equal(err.report.status, 'failed')
        assert.equal(err.report.error.message, 'throw-option failure')
        return true
      },
    )

    s.add('role:throw,cmd:do', function (msg, reply) {
      reply(null, { ok: true })
    })
    s.add('role:throw,cmd:undo-bad', function (msg, reply) {
      reply(new Error('undo also broke'))
    })

    await assert.rejects(
      () =>
        s.saga(
          [
            {
              name: 'a',
              act: { role: 'throw', cmd: 'do' },
              compensate: { role: 'throw', cmd: 'undo-bad' },
            },
            { name: 'b', act: { role: 'throw', cmd: 'fail' } },
          ],
          { throw: true },
        ),
      (err) => {
        assert.equal(err.code, 'saga_rollback_failed')
        assert.equal(err.report.status, 'rollback_failed')
        assert.equal(err.report.rollback.failed.length, 1)
        return true
      },
    )
  })
})
