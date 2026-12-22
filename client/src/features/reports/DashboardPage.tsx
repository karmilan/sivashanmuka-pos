import { useQuery } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { Button } from '../../components/ui/button'
import { ApiClientError, apiRequest } from '../../lib/api'

type Props = { shopId: string | null }

export function DashboardPage({ shopId }: Props) {
  const [preset, setPreset] = useState('today')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [active, setActive] = useState({ from: '', to: '' })
  function currentRange(presetValue: string) {
    if (presetValue === 'custom') return { from, to }
    const today = new Date()
    const local = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    if (presetValue === '7days') {
      const start = new Date(today)
      start.setDate(start.getDate() - 6)
      return { from: local(start), to: local(today) }
    }
    if (presetValue === 'month') return { from: local(new Date(today.getFullYear(), today.getMonth(), 1)), to: local(today) }
    return { from: local(today), to: local(today) }
  }
  const query = useQuery({
    queryKey: ['dashboard', shopId, active.from, active.to],
    queryFn: () => {
      const params = new URLSearchParams()
      if (shopId) params.set('shopId', shopId)
      if (active.from) params.set('from', active.from)
      if (active.to) params.set('to', active.to)
      return apiRequest<any>(`/reports/dashboard${params.toString() ? `?${params.toString()}` : ''}`)
    },
  })
  function submit(event: FormEvent) {
    event.preventDefault()
    setActive(currentRange(preset))
  }
  if (query.isLoading) return <p className="muted">Loading dashboard…</p>
  if (query.isError) return <p className="form-error" role="alert">{query.error instanceof ApiClientError ? query.error.message : 'Could not load the dashboard.'}</p>
  const data = query.data
  const cards = [
    ['Today sales', data.todaySales.net],
    ['Monthly sales', data.monthlySales.net],
    ['Completed sales', String(data.completedSales)],
    ['Purchase total', data.purchaseTotal],
    ['Dealer outstanding', data.dealerOutstanding],
    ['Inventory value', data.inventoryValueReliable ? data.inventoryValue : 'Cost unavailable'],
  ]
  return (
    <section className="workspace-section">
      <div className="section-heading">
        <div><p className="eyebrow">BUSINESS OVERVIEW</p><h2>Dashboard</h2></div>
        <span className="count-label">{data.openCashSessionCount} open cash sessions</span>
      </div>
      <form className="mb-4 flex flex-wrap items-end gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1 text-sm">Period
          <select value={preset} onChange={(event) => setPreset(event.target.value)}><option value="today">Today</option><option value="7days">Last 7 days</option><option value="month">This month</option><option value="custom">Custom date range</option></select>
        </label>
        {preset === 'custom' && <><label className="flex flex-col gap-1 text-sm">From<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label><label className="flex flex-col gap-1 text-sm">To<input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label></>}
        <Button type="submit" className="min-h-12">View</Button>
      </form>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        {cards.map(([label, value]) => (
          <article className="rounded-lg border border-border bg-white p-4" key={label}>
            <p className="muted text-sm">{label}</p><strong className="mt-2 block text-xl">{value}</strong>
          </article>
        ))}
      </div>
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <article className="rounded-lg border border-border bg-white p-4">
          <h3>Sales by payment method</h3>
          {data.paymentTotals.length === 0 ? <p className="muted mt-2">No completed sales in this period.</p> : (
            <div className="mt-3 space-y-2">{data.paymentTotals.map((row: any) => <div className="flex justify-between" key={row.method}><span>{row.method}</span><strong>{row.amount}</strong></div>)}</div>
          )}
        </article>
        <article className="rounded-lg border border-border bg-white p-4">
          <h3>Stock alerts</h3>
          <p className="mt-2">Low stock: <strong>{data.lowStockCount}</strong></p>
          <p>Expired batches: <strong>{data.expiredStockCount}</strong></p>
          {data.expiringStock.length > 0 && <p className="mt-2 text-sm">{data.expiringStock.length} batches expire within 30 days.</p>}
        </article>
      </div>
      <article className="mt-4 rounded-lg border border-border bg-white p-4">
        <h3>Recent completed sales</h3>
        {data.recentSales.length === 0 ? <p className="muted mt-2">No completed sales.</p> : (
          <div className="mt-3 overflow-x-auto"><table className="w-full text-sm"><thead><tr><th>Shop</th><th>Receipt</th><th>Cashier</th><th>Total</th></tr></thead><tbody>
            {data.recentSales.map((sale: any) => <tr key={sale.id}><td>{sale.shop.name}</td><td>{sale.receiptNumber}</td><td>{sale.cashier?.name ?? '-'}</td><td>{sale.total}</td></tr>)}
          </tbody></table></div>
        )}
      </article>
    </section>
  )
}
