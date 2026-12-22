import { useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '../../components/ui/button'
import { ApiClientError, apiRequest } from '../../lib/api'

type Props = { shopId: string | null; isOwner: boolean; role: 'OWNER' | 'MANAGER' | 'CASHIER' }

const reports = [
  ['sales-summary', 'Sales Summary'],
  ['sales-by-payment', 'Sales by Payment Method'],
  ['product-sales', 'Product Sales'],
  ['inventory', 'Inventory'],
  ['stock-movements', 'Stock Movement History'],
  ['purchases', 'Purchase Report'],
  ['dealer-balances', 'Dealer Balance'],
  ['cash-sessions', 'Cash Sessions'],
  ['expenses', 'Expenses'],
] as const

export function ReportsPage({ shopId, role }: Props) {
  const [report, setReport] = useState<string>('sales-summary')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [receipt, setReceipt] = useState('')
  const [active, setActive] = useState({ report, from, to, receipt })
  const available = role === 'CASHIER'
    ? reports.filter(([key]) => key === 'sales-summary' || key === 'sales-by-payment' || key === 'inventory' || key === 'stock-movements' || key === 'cash-sessions')
    : reports
  const query = useQuery({
    queryKey: ['reports', active.report, shopId, active.from, active.to, active.receipt],
    queryFn: () => {
      const params = new URLSearchParams()
      if (shopId) params.set('shopId', shopId)
      if (active.from) params.set('from', active.from)
      if (active.to) params.set('to', active.to)
      if (active.receipt) params.set('receipt', active.receipt)
      return apiRequest<any>(`/reports/${active.report}?${params.toString()}`)
    },
  })
  function submit(event: FormEvent) {
    event.preventDefault()
    setActive({ report, from, to, receipt })
  }
  return (
    <section className="workspace-section">
      <div className="section-heading"><div><p className="eyebrow">BUSINESS RECORDS</p><h2>Reports</h2></div></div>
      <form className="mb-4 flex flex-wrap items-end gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1 text-sm">Report<select value={report} onChange={(event) => setReport(event.target.value)}>{available.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label className="flex flex-col gap-1 text-sm">From<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-sm">To<input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
        {(report === 'sales-summary' || report === 'sales-by-payment') && <label className="flex flex-col gap-1 text-sm">Receipt<input value={receipt} onChange={(event) => setReceipt(event.target.value)} placeholder="Receipt number" /></label>}
        <Button type="submit" className="min-h-12">View report</Button>
      </form>
      {query.isLoading && <p className="muted">Loading report…</p>}
      {query.isError && <p className="form-error" role="alert">{query.error instanceof ApiClientError ? query.error.message : 'Could not load this report.'}</p>}
      {query.data && (
        <div className="overflow-x-auto rounded-lg border border-border bg-white p-4">
          {active.report === 'sales-summary' && <SalesSummary data={query.data} />}
          {active.report === 'sales-by-payment' && <SimpleTable title="Payment totals" rows={query.data.totals} columns={[['method', 'Method'], ['amount', 'Amount']]} />}
          {active.report === 'product-sales' && <SimpleTable title="Products" rows={query.data.rows} columns={[['productName', 'Product'], ['category', 'Category'], ['quantity', 'Quantity'], ['revenue', 'Revenue']]} />}
          {active.report === 'inventory' && <><SimpleTable title="Current stock" rows={query.data.rows} columns={[['shopName', 'Shop'], ['productName', 'Product'], ['quantityOnHand', 'On hand'], ['reorderLevel', 'Reorder'], ['lowStock', 'Low stock']]} /><SimpleTable title="Batches" rows={query.data.batches} columns={[['shopName', 'Shop'], ['productName', 'Product'], ['batchCode', 'Batch'], ['expiryDate', 'Expiry'], ['remainingQty', 'Quantity'], ['state', 'Status']]} /></>}
          {active.report === 'stock-movements' && <SimpleTable title="Movements" rows={query.data.rows} columns={[['shop.name', 'Shop'], ['product.name', 'Product'], ['movementType', 'Type'], ['qtyDelta', 'Quantity'], ['actor.name', 'Actor'], ['reason', 'Reason'], ['createdAt', 'Date']]} />}
          {active.report === 'purchases' && <SimpleTable title="Purchases" rows={query.data.rows} columns={[['shop.name', 'Shop'], ['dealer.name', 'Dealer'], ['invoiceNumber', 'Invoice'], ['purchaseDate', 'Date'], ['grandTotal', 'Cost'], ['paymentStatus', 'Payment']]} />}
          {active.report === 'dealer-balances' && <><SimpleTable title="Dealer balances" rows={query.data.rows} columns={[['dealerName', 'Dealer'], ['outstanding', 'Outstanding']]} /><SimpleTable title="Pending cheques" rows={query.data.rows.flatMap((row: any) => row.pendingCheques.map((cheque: any) => ({ dealerName: row.dealerName, ...cheque })))} columns={[['dealerName', 'Dealer'], ['chequeNumber', 'Cheque'], ['chequeDate', 'Date'], ['amount', 'Amount'], ['shop.name', 'Shop']]} /></>}
          {active.report === 'cash-sessions' && <SimpleTable title="Cash sessions" rows={query.data.rows} columns={[['shop.name', 'Shop'], ['cashier.name', 'Cashier'], ['openedAt', 'Opened'], ['openingFloat', 'Opening'], ['closingExpectedCash', 'Expected'], ['closingCountedCash', 'Counted'], ['closingVariance', 'Variance']]} />}
          {active.report === 'expenses' && <><p className="mb-3"><strong>Total:</strong> {query.data.total}</p><SimpleTable title="Expenses" rows={query.data.rows} columns={[['shop.name', 'Shop'], ['actor.name', 'Recorded by'], ['amount', 'Amount'], ['reason', 'Details'], ['createdAt', 'Date']]} /></>}
        </div>
      )}
    </section>
  )
}

function SalesSummary({ data }: { data: any }) {
  return <div><p className="mb-3 text-sm text-muted-foreground">{data.definition}</p><div className="grid grid-cols-2 gap-3 md:grid-cols-4"><Metric label="Gross sales" value={data.grossSales}/><Metric label="Discounts" value={data.discounts}/><Metric label="Returns" value={data.returns}/><Metric label="Net sales" value={data.netSales}/></div></div>
}
function Metric({ label, value }: { label: string; value: string }) { return <div><span className="text-sm text-muted-foreground">{label}</span><strong className="block">{value}</strong></div> }
function valueAt(row: any, path: string): any { return path.split('.').reduce((value, key) => value?.[key], row) }
function SimpleTable({ title, rows, columns }: { title: string; rows: any[]; columns: Array<[string, string]> }) {
  return <div className="mb-4"><h3>{title}</h3>{rows.length === 0 ? <p className="muted mt-2">No records found.</p> : <div className="mt-2 overflow-x-auto"><table className="w-full text-sm"><thead><tr>{columns.map(([, label]) => <th key={label}>{label}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={index}>{columns.map(([path, label]) => <td key={label}>{typeof valueAt(row, path) === 'boolean' ? (valueAt(row, path) ? 'Yes' : 'No') : String(valueAt(row, path) ?? '-')}</td>)}</tr>)}</tbody></table></div>}</div>
}
