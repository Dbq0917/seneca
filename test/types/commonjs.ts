// Consumer with module commonjs and esModuleInterop.
import Seneca from 'seneca'

declare module 'seneca' {
  interface Instance {
    make_widget(): number
  }
}

const seneca = Seneca({ log: 'silent' })
seneca.add('a:1', function (msg, reply) {
  reply({ ok: true })
})

// Augmented above; visible after chaining too.
const widget: number = seneca.add('b:1').make_widget()
void widget

// @ts-expect-error: not a Seneca method
seneca.nope()

// @ts-expect-error: augmented only in the ES module program (augment.d.mts)
seneca.make_thing('x')

// Saga (compensating step table) API types.
async function sagaTypeChecks(instance: Seneca.Instance) {
  const report: Seneca.SagaReport = await instance.saga([
    {
      name: 'deduct',
      act: { role: 'inventory', cmd: 'deduct', sku: 'SKU1' },
      compensate: { role: 'inventory', cmd: 'restore', sku: 'SKU1' },
    },
    {
      name: 'charge',
      run: (ctx) => ({
        role: 'payment',
        cmd: 'charge',
        reservationId: ctx.results.deduct.reservationId,
      }),
      compensate: async (ctx) => {
        await ctx.seneca.post({
          role: 'payment',
          cmd: 'refund',
          reservationId: ctx.result && ctx.result.reservationId,
        })
      },
    },
  ])

  if ('rollback_failed' === report.status) {
    const failedName: string = report.rollback.failed[0].name
    const originalCode: string | undefined =
      report.errorDetail && report.errorDetail.code
    void failedName
    void originalCode
  }

  const typed = await instance.saga<{ orderId: string }>(
    [{ name: 'a', act: 'role:x,cmd:do' }],
    { data: { orderId: 'o1' }, throw: false, name: 'order' },
  )
  if (typed.data) {
    const orderId: string = typed.data.orderId
    void orderId
  }

  // @ts-expect-error: the step table must be an array
  await instance.saga({ name: 'bad' })
}

void sagaTypeChecks
