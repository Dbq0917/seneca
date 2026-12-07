// Saga API types under the nodenext/ESM consumer project.
import Seneca from 'seneca'
import type { SagaReport, SagaStepSpec, SagaOptions, SagaContext } from 'seneca'

const seneca: Seneca.Instance = Seneca()

type OrderData = { orderId: string }

const steps: SagaStepSpec<OrderData>[] = [
  {
    name: 'deduct-inventory',
    act: { role: 'inventory', cmd: 'deduct', sku: 'SKU1', qty: 1 },
    compensate: { role: 'inventory', cmd: 'restore', sku: 'SKU1', qty: 1 },
  },
  {
    name: 'charge-payment',
    run: (ctx: SagaContext<OrderData>) => ({
      role: 'payment',
      cmd: 'charge',
      orderId: ctx.data.orderId,
    }),
    compensate: async (ctx) => {
      await ctx.seneca.post('role:payment,cmd:refund', {
        orderId: ctx.data.orderId,
      })
    },
  },
]

const options: SagaOptions<OrderData> = { data: { orderId: 'o-1' } }

async function runOrder(): Promise<SagaReport<OrderData>> {
  return await seneca.saga(steps, options)
}

void runOrder
