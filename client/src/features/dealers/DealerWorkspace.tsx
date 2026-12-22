import { useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '../../components/ui/button'
import { apiRequest } from '../../lib/api'
import { parseMoneyCents } from '../pos/money'
import type { Role, ShopDto } from '../../../../shared/api'

type Tab = 'dealers' | 'purchases' | 'payments' | 'cheques' | 'returns'

type Dealer = {
  id: string
  name: string
  contactPerson: string | null
  phone: string
  address: string | null
  email: string | null
  notes: string | null
  active: boolean
  outstandingBalance: string | null
}

type Purchase = {
  id: string
  invoiceNumber: string
  purchaseDate: string
  dueDate: string | null
  isOverdue: boolean
  status: 'DRAFT' | 'RECEIVED' | 'CANCELLED'
  paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID'
  grandTotal: string
  outstandingAmount: string
  dealer: { id: string; name: string }
  lines: Array<{ id: string; productId: string; productName: string; quantity: string; unitCost: string; returnedQty: string }>
}

type DealerAccount = {
  dealer: Dealer
  outstandingBalance: string | null
  outstandingPurchaseAmount: string
  totalPurchases: string
  totalPayments: string
  overdueAmount: string
  availableCredit: string
  pendingChequeAmount: string
  unreviewedRefundCount: number
  unreviewedChequeCount: number
  legacyCreditNoteCount: number
  purchases: Array<{ id: string; invoiceNumber: string; purchaseDate: string; dueDate: string | null; status: string; paymentStatus: string; grandTotal: string; amountPaid: string; outstandingAmount: string; isOverdue: boolean }>
  payments: Array<{ id: string; amount: string; paymentDate: string; method: string; reference: string | null; availableAmount: string; completed: boolean; chequeOutcome: string | null; isUnlinkedCheque: boolean }>
  returns: Array<{ id: string; totalValue: string; returnDate: string; disposition: string; allocationManaged: boolean; cashReview: { cashAmount: string } | null }>
  cheques: Array<{ id: string; chequeNumber: string; status: string; amount: string }>
  allocations: Array<{ id: string; paymentId: string | null; returnId: string | null; amount: string; createdAt: string; createdBy: { name: string }; reversedAt: string | null; reversedBy: { name: string } | null; reversalReason: string | null; purchase: { invoiceNumber: string } }>
  ledger: Array<{ id: string; entryType: string; referenceNo: string; description: string; debit: string; credit: string; runningBalance: string }>
}

function isPositiveMoney(value: string) {
  const cents = parseMoneyCents(value)
  return cents !== null && cents > 0n
}

function remainingReturnCredit(total: string, cash: string) {
  const totalCents = parseMoneyCents(total)
  const cashCents = parseMoneyCents(cash)
  if (totalCents === null || cashCents === null || cashCents > totalCents) return 'Needs review'
  const remaining = totalCents - cashCents
  return `${remaining / 100n}.${String(remaining % 100n).padStart(2, '0')}`
}

function today() {
  const date = new Date()
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function DealerWorkspace({ shop }: { shop: ShopDto & { role: Role } }) {
  const queryClient = useQueryClient()
  const [tab, setTab] = useState<Tab>('dealers')
  const [search, setSearch] = useState('')
  const [notice, setNoticeText] = useState('')
  const [noticeIsError, setNoticeIsError] = useState(false)
  const [selectedDealerId, setSelectedDealerId] = useState<string | null>(null)
  const [chequeDealerId, setChequeDealerId] = useState('')
  const [returnPurchaseId, setReturnPurchaseId] = useState('')
  const [purchaseSearch, setPurchaseSearch] = useState('')
  const [paymentChoice, setPaymentChoice] = useState<'PAID_IN_FULL' | 'PARTIALLY_PAID' | 'CREDIT'>('CREDIT')
  const [draftDueDates, setDraftDueDates] = useState<Record<string, string>>({})
  const [receiveChoices, setReceiveChoices] = useState<Record<string, string>>({})
  const [purchaseFilter, setPurchaseFilter] = useState<'ALL' | 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'OVERDUE'>('ALL')
  const [returnDisposition, setReturnDisposition] = useState<'CREDIT_NOTE' | 'CASH_REFUND'>('CREDIT_NOTE')
  const purchaseKeyRef = useRef<string | null>(null)
  const paymentKeyRef = useRef<string | null>(null)
  const returnKeyRef = useRef<string | null>(null)
  const chequeKeyRef = useRef<string | null>(null)
  const allocationKeyRef = useRef<string | null>(null)

  function setNotice(message: string) {
    setNoticeIsError(false)
    setNoticeText(message)
  }

  function showError(error: unknown, fallback: string) {
    setNoticeIsError(true)
    setNoticeText(error instanceof Error ? error.message : fallback)
  }

  const dealersQuery = useQuery({
    queryKey: ['dealers', shop.id, search],
    queryFn: () => apiRequest<{ dealers: Dealer[] }>(`/shops/${shop.id}/dealers?q=${encodeURIComponent(search)}`),
  })
  const purchasesQuery = useQuery({
    queryKey: ['purchases', shop.id],
    queryFn: () => apiRequest<{ purchases: Purchase[] }>(`/shops/${shop.id}/purchases`),
  })
  const paymentsQuery = useQuery({
    queryKey: ['dealer-payments', shop.id],
    queryFn: () => apiRequest<{ payments: Array<{ id: string; amount: string; method: string; paymentDate: string; reference: string | null; chequeOutcome: string | null; dealer: { name: string } }> }>(`/shops/${shop.id}/dealer-payments`),
  })
  const chequesQuery = useQuery({
    queryKey: ['dealer-cheques', shop.id],
    queryFn: () => apiRequest<{ cheques: Array<{ id: string; chequeNumber: string; bankName: string; amount: string; status: string; recordedDate: string; dealer: { name: string } }> }>(`/shops/${shop.id}/dealer-cheques`),
  })
  const returnsQuery = useQuery({
    queryKey: ['purchase-returns', shop.id],
    queryFn: () => apiRequest<{ returns: Array<{ id: string; totalValue: string; returnDate: string; reason: string; disposition: string; dealer: { name: string } }> }>(`/shops/${shop.id}/purchase-returns`),
  })
  const productsQuery = useQuery({
    queryKey: ['dealer-products'],
    queryFn: () => apiRequest<{ products: Array<{ id: string; name: string; sku: string | null }> }>('/products?page=1&pageSize=100'),
  })
  const accountQuery = useQuery({
    queryKey: ['dealer-account', shop.id, selectedDealerId],
    enabled: Boolean(selectedDealerId),
    queryFn: () => apiRequest<DealerAccount>(
      `/shops/${shop.id}/dealers/${selectedDealerId}/account`,
    ),
  })

  const canManage = shop.role === 'OWNER' || shop.role === 'MANAGER'
  const invalidateDealerData = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['dealers', shop.id] }),
      queryClient.invalidateQueries({ queryKey: ['purchases', shop.id] }),
      queryClient.invalidateQueries({ queryKey: ['dealer-payments', shop.id] }),
      queryClient.invalidateQueries({ queryKey: ['dealer-cheques', shop.id] }),
      queryClient.invalidateQueries({ queryKey: ['purchase-returns', shop.id] }),
      queryClient.invalidateQueries({ queryKey: ['dealer-account', shop.id] }),
    ])
  }

  const createDealer = useMutation({
    mutationFn: (body: object) => apiRequest<{ dealer: Dealer }>(`/shops/${shop.id}/dealers`, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(body),
    }),
    onSuccess: async () => { setNotice('Dealer added.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not add the dealer.'),
  })

  const updateDealer = useMutation({
    mutationFn: ({ id, body }: { id: string; body: object }) =>
      apiRequest(`/shops/${shop.id}/dealers/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    onSuccess: async () => { setNotice('Dealer updated.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not update the dealer.'),
  })

  const setDueDate = useMutation({
    mutationFn: ({ id, dueDate }: { id: string; dueDate: string }) =>
      apiRequest(`/shops/${shop.id}/purchases/${id}/due-date`, { method: 'POST', body: JSON.stringify({ dueDate }) }),
    onSuccess: async () => { setNotice('Due date saved.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not save the due date.'),
  })

  const receivePurchase = useMutation({
    mutationFn: ({ purchaseId, ...body }: { purchaseId: string; dueDate?: string; paymentChoice?: string; amountPaid?: string; paymentMethod?: string }) =>
      apiRequest(`/shops/${shop.id}/purchases/${purchaseId}/receive`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    onSuccess: async () => { setNotice('Purchase received and stock updated.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not receive the purchase.'),
  })

  const recordPayment = useMutation({
    mutationFn: (body: object) => {
      paymentKeyRef.current ??= crypto.randomUUID()
      return apiRequest(`/shops/${shop.id}/dealer-payments`, {
      method: 'POST',
      headers: { 'Idempotency-Key': paymentKeyRef.current },
      body: JSON.stringify(body),
      })
    },
    onSuccess: async () => { paymentKeyRef.current = null; setNotice('Dealer payment recorded.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not record the payment.'),
  })

  const recordCheque = useMutation({
    mutationFn: (body: object) => {
      chequeKeyRef.current ??= crypto.randomUUID()
      return apiRequest(`/shops/${shop.id}/dealer-cheques`, {
        method: 'POST',
        headers: { 'Idempotency-Key': chequeKeyRef.current },
        body: JSON.stringify(body),
      })
    },
    onSuccess: async () => { chequeKeyRef.current = null; setNotice('Cheque added as pending.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not add the cheque.'),
  })

  const changeCheque = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'CLEARED' | 'BOUNCED' | 'CANCELLED' }) =>
      apiRequest(`/shops/${shop.id}/dealer-cheques/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
    onSuccess: async () => { setNotice('Cheque status updated.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not update the cheque.'),
  })
  const createPurchase = useMutation({
    mutationFn: (body: object) => {
      purchaseKeyRef.current ??= crypto.randomUUID()
      return apiRequest(`/shops/${shop.id}/purchases`, {
      method: 'POST',
      headers: { 'Idempotency-Key': purchaseKeyRef.current },
      body: JSON.stringify(body),
      })
    },
    onSuccess: async () => { purchaseKeyRef.current = null; setNotice('Purchase draft saved.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not save the purchase.'),
  })
  const createReturn = useMutation({
    mutationFn: (body: object) => {
      returnKeyRef.current ??= crypto.randomUUID()
      return apiRequest(`/shops/${shop.id}/purchase-returns`, {
        method: 'POST',
        headers: { 'Idempotency-Key': returnKeyRef.current },
        body: JSON.stringify(body),
      })
    },
    onSuccess: async () => { returnKeyRef.current = null; setNotice('Purchase return recorded and stock updated.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not record the purchase return.'),
  })
  const allocatePayment = useMutation({
    mutationFn: ({ paymentId, purchaseId, amount }: { paymentId: string; purchaseId: string; amount: string }) => {
      allocationKeyRef.current ??= crypto.randomUUID()
      return apiRequest(`/shops/${shop.id}/dealer-payments/${paymentId}/allocations`, {
        method: 'POST',
        headers: { 'Idempotency-Key': allocationKeyRef.current },
        body: JSON.stringify({ allocations: [{ purchaseId, amount }] }),
      })
    },
    onSuccess: async () => { allocationKeyRef.current = null; setNotice('Payment applied to purchase.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not apply the payment.'),
  })
  const reverseAllocation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      apiRequest(`/shops/${shop.id}/dealer-allocations/${id}/reverse`, { method: 'POST', body: JSON.stringify({ reason }) }),
    onSuccess: async () => { setNotice('Payment allocation reversed.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not reverse the allocation.'),
  })
  const reviewRefund = useMutation({
    mutationFn: ({ id, cashReceived }: { id: string; cashReceived: string }) =>
      apiRequest(`/shops/${shop.id}/purchase-returns/${id}/review-cash`, { method: 'POST', body: JSON.stringify({ cashReceived }) }),
    onSuccess: async () => { setNotice('Cash received confirmed.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not confirm the refund.'),
  })
  const reviewChequePayment = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      apiRequest(`/shops/${shop.id}/dealer-payments/${id}/review-cheque`, { method: 'POST', body: JSON.stringify({ status }) }),
    onSuccess: async () => { setNotice('Cheque payment outcome confirmed.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not confirm the cheque payment.'),
  })
  const applyEarlierCredits = useMutation({
    mutationFn: (dealerId: string) =>
      apiRequest(`/shops/${shop.id}/dealers/${dealerId}/apply-credit-notes`, { method: 'POST' }),
    onSuccess: async () => { setNotice('Earlier credit notes applied.'); await invalidateDealerData() },
    onError: (error) => showError(error, 'Could not apply earlier credit notes.'),
  })

  function submitDealerForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    createDealer.mutate({
      name: String(form.get('name')),
      phone: String(form.get('phone')),
      contactPerson: String(form.get('contactPerson') ?? '') || undefined,
      address: String(form.get('address') ?? '') || undefined,
      email: String(form.get('email') ?? '') || undefined,
      notes: String(form.get('notes') ?? '') || undefined,
      active: true,
    })
  }

  function submitPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    recordPayment.mutate({
      dealerId: String(form.get('dealerId')),
      paymentDate: String(form.get('paymentDate')),
      amount: String(form.get('amount')),
      method: String(form.get('method')),
      reference: String(form.get('reference') ?? '') || undefined,
      notes: String(form.get('notes') ?? '') || undefined,
    })
  }

  function submitCheque(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    recordCheque.mutate({
      dealerId: String(form.get('dealerId')),
      purchaseId: String(form.get('purchaseId') ?? '') || undefined,
      chequeNumber: String(form.get('chequeNumber')),
      bankName: String(form.get('bankName')),
      chequeDate: String(form.get('chequeDate')),
      recordedDate: today(),
      amount: String(form.get('amount')),
      notes: String(form.get('notes') ?? '') || undefined,
    })
  }
  function submitPurchase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    createPurchase.mutate({
      dealerId: String(form.get('dealerId')),
      invoiceNumber: String(form.get('invoiceNumber')),
      purchaseDate: String(form.get('purchaseDate')),
      dueDate: String(form.get('dueDate') ?? '') || undefined,
      paymentChoice,
      amountPaid: String(form.get('amountPaid') ?? '0'),
      notes: String(form.get('notes') ?? '') || undefined,
      lines: [{
        productId: String(form.get('productId')),
        quantity: String(form.get('quantity')),
        unitCost: String(form.get('unitCost')),
        expiryDate: String(form.get('expiryDate') ?? '') || undefined,
        batchCode: String(form.get('batchCode') ?? '') || undefined,
      }],
    })
  }
  function submitReturn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    createReturn.mutate({
      purchaseId: String(form.get('purchaseId')),
      purchaseLineId: String(form.get('purchaseLineId')),
      returnDate: String(form.get('returnDate')),
      reason: String(form.get('reason')),
      disposition: String(form.get('disposition')),
      cashReceived: returnDisposition === 'CASH_REFUND' ? String(form.get('cashReceived')) : undefined,
      creditNoteNumber: String(form.get('creditNoteNumber') ?? '') || undefined,
      lines: [{
        purchaseLineId: String(form.get('purchaseLineId')),
        quantity: String(form.get('quantity')),
      }],
    })
  }

  return (
    <section className="workspace-section">
      <nav className="mb-4 flex flex-wrap gap-2" aria-label="Dealer pages">
        {(['dealers', 'purchases', 'payments', 'cheques', 'returns'] as Tab[]).map((item) =>
          <Button key={item} type="button" className="min-h-12" variant={tab === item ? 'default' : 'secondary'} onClick={() => setTab(item)}>
            {item === 'dealers' ? 'Dealers' : item === 'purchases' ? 'Purchases' : item === 'payments' ? 'Dealer Payments' : item === 'cheques' ? 'Cheques' : 'Purchase Returns'}
          </Button>)}
      </nav>
      {notice && <p className={noticeIsError ? 'form-error' : 'form-success'} role={noticeIsError ? 'alert' : 'status'}>{notice}</p>}

      {tab === 'dealers' && <>
        <div className="section-heading"><div><p className="eyebrow">DEALER LIST</p><h2>Dealers</h2></div></div>
        <input className="mb-4 h-12 rounded-md border px-3" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search dealer name or phone" />
        {canManage && <form className="staff-form mb-4" onSubmit={submitDealerForm}>
          <h3>Add a dealer</h3>
          <label>Dealer / business name<input name="name" required /></label>
          <label>Phone number<input name="phone" required /></label>
          <label>Contact person<input name="contactPerson" /></label>
          <label>Address<input name="address" /></label>
          <label>Email<input name="email" type="email" /></label>
          <label>Notes<input name="notes" /></label>
          <Button className="primary-button" type="submit" disabled={createDealer.isPending}>Add dealer</Button>
        </form>}
        <div className="staff-list">
          {dealersQuery.data?.dealers.map((dealer) =>
            <article className="staff-row" key={dealer.id}>
              <div><h3>{dealer.name}</h3><p>{dealer.phone}</p></div>
              <strong>{dealer.outstandingBalance === null ? 'Account needs review' : `LKR ${dealer.outstandingBalance}`}</strong>
              <span>{dealer.active ? 'Active' : 'Inactive'}</span>
              <Button type="button" variant="secondary" onClick={() => setSelectedDealerId(dealer.id)}>View account</Button>
            </article>)}
        </div>
        {accountQuery.data && selectedDealerId &&
          <div className="staff-form mt-4">
            <h3>{accountQuery.data.dealer.name} account</h3>
            {canManage && <form key={accountQuery.data.dealer.id} onSubmit={(event) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              updateDealer.mutate({ id: selectedDealerId, body: {
                name: String(form.get('name')), phone: String(form.get('phone')),
                contactPerson: String(form.get('contactPerson')), address: String(form.get('address')),
                email: String(form.get('email')), notes: String(form.get('notes')),
                active: form.get('active') === 'true',
              } })
            }}>
              <h4>Edit dealer</h4>
              <label>Dealer name<input name="name" defaultValue={accountQuery.data.dealer.name} required /></label>
              <label>Phone<input name="phone" defaultValue={accountQuery.data.dealer.phone} required /></label>
              <label>Contact person<input name="contactPerson" defaultValue={accountQuery.data.dealer.contactPerson ?? ''} /></label>
              <label>Address<input name="address" defaultValue={accountQuery.data.dealer.address ?? ''} /></label>
              <label>Email<input name="email" type="email" defaultValue={accountQuery.data.dealer.email ?? ''} /></label>
              <label>Notes<input name="notes" defaultValue={accountQuery.data.dealer.notes ?? ''} /></label>
              <label>Status<select name="active" defaultValue={String(accountQuery.data.dealer.active)}><option value="true">Active</option><option value="false">Inactive</option></select></label>
              <Button type="submit" disabled={updateDealer.isPending}>Save dealer</Button>
            </form>}
            <p><strong>Outstanding:</strong> {accountQuery.data.outstandingBalance === null ? 'Review needed' : `LKR ${accountQuery.data.outstandingBalance}`}</p>
            <p><strong>Total purchases:</strong> LKR {accountQuery.data.totalPurchases} · <strong>Completed payments:</strong> LKR {accountQuery.data.totalPayments}</p>
            <p><strong>Purchase balances:</strong> LKR {accountQuery.data.outstandingPurchaseAmount} · <strong>Overdue:</strong> LKR {accountQuery.data.overdueAmount}</p>
            <p><strong>Available dealer credit:</strong> LKR {accountQuery.data.availableCredit}</p>
            <p><strong>Pending cheques:</strong> LKR {accountQuery.data.pendingChequeAmount}</p>
            {accountQuery.data.unreviewedRefundCount > 0 && <p className="form-error">Confirm cash received for older refunds before using these balances.</p>}
            {accountQuery.data.unreviewedChequeCount > 0 && <p className="form-error">Confirm older cheque payments before using these balances.</p>}
            {accountQuery.data.legacyCreditNoteCount > 0 && <div>
              <p className="form-error">Earlier credit notes still need reconciliation; available credit may be incomplete.</p>
              {canManage && <Button type="button" disabled={applyEarlierCredits.isPending} onClick={() => applyEarlierCredits.mutate(selectedDealerId)}>Apply earlier credit notes</Button>}
            </div>}
            <h4>Purchases</h4>
            {accountQuery.data.purchases.filter((purchase) => purchase.status === 'RECEIVED').map((purchase) =>
              <div key={purchase.id}>
                <p>{purchase.invoiceNumber} · {purchase.purchaseDate.slice(0, 10)} · {purchase.dueDate ? `Due ${purchase.dueDate.slice(0, 10)}` : isPositiveMoney(purchase.outstandingAmount) ? 'Due date required' : 'No due date'} · Total {purchase.grandTotal} · Paid {purchase.amountPaid} · Remaining {purchase.outstandingAmount} · {purchase.paymentStatus}{purchase.isOverdue ? ' · Overdue' : ''}</p>
                {canManage && !purchase.dueDate && isPositiveMoney(purchase.outstandingAmount) && <form onSubmit={(event) => {
                  event.preventDefault()
                  setDueDate.mutate({ id: purchase.id, dueDate: String(new FormData(event.currentTarget).get('dueDate')) })
                }}><label>Due date<input name="dueDate" type="date" min={purchase.purchaseDate.slice(0, 10)} required /></label><Button type="submit" disabled={setDueDate.isPending}>Save due date</Button></form>}
              </div>)}
            <h4>Cheques</h4>
            {accountQuery.data.cheques.map((cheque) => <p key={cheque.id}>{cheque.chequeNumber} · {cheque.status} · LKR {cheque.amount}</p>)}
            {accountQuery.data.payments.filter((payment) => payment.isUnlinkedCheque && (payment.chequeOutcome === 'NEEDS_REVIEW' || payment.chequeOutcome === 'CLEARED')).map((payment) =>
              <form key={payment.id} onSubmit={(event) => {
                event.preventDefault()
                reviewChequePayment.mutate({ id: payment.id, status: String(new FormData(event.currentTarget).get('status')) })
              }}>
                <h4>Older cheque payment: {payment.paymentDate.slice(0, 10)} · LKR {payment.amount} · {payment.chequeOutcome === 'NEEDS_REVIEW' ? 'Needs review' : 'Cleared'}</h4>
                <label>Cheque outcome<select name="status"><option value="CLEARED">Cleared</option><option value="BOUNCED">Bounced</option><option value="CANCELLED">Cancelled</option></select></label>
                <Button type="submit" disabled={!canManage || reviewChequePayment.isPending}>Confirm cheque outcome</Button>
              </form>)}
            {canManage && accountQuery.data.payments.some((payment) => isPositiveMoney(payment.availableAmount)) &&
              <form onSubmit={(event) => {
                event.preventDefault()
                const form = new FormData(event.currentTarget)
                allocatePayment.mutate({ paymentId: String(form.get('paymentId')), purchaseId: String(form.get('purchaseId')), amount: String(form.get('amount')) })
              }}>
                <h4>Apply an unallocated payment</h4>
                <label>Payment<select name="paymentId" required>{accountQuery.data.payments.filter((payment) => isPositiveMoney(payment.availableAmount)).map((payment) =>
                  <option key={payment.id} value={payment.id}>{payment.paymentDate.slice(0, 10)} · Available LKR {payment.availableAmount}</option>)}</select></label>
                <label>Purchase<select name="purchaseId" required>{accountQuery.data.purchases.filter((purchase) => purchase.status === 'RECEIVED' && isPositiveMoney(purchase.outstandingAmount)).map((purchase) =>
                  <option key={purchase.id} value={purchase.id}>{purchase.invoiceNumber} · Remaining LKR {purchase.outstandingAmount}</option>)}</select></label>
                <label>Amount<input name="amount" inputMode="decimal" required /></label>
                <Button type="submit" disabled={allocatePayment.isPending}>Apply payment</Button>
              </form>}
            <h4>Payment history</h4>
            {accountQuery.data.payments.map((payment) => <p key={payment.id}>{payment.paymentDate.slice(0, 10)} · {payment.method} · LKR {payment.amount} · {payment.reference ?? 'No reference'} · {payment.chequeOutcome === 'NEEDS_REVIEW' ? 'Cheque outcome needs confirmation' : payment.chequeOutcome ?? 'Completed'} · Unallocated LKR {payment.availableAmount}</p>)}
            <h4>Returns and credit notes</h4>
            {accountQuery.data.returns.map((entry) => <p key={entry.id}>{entry.returnDate.slice(0, 10)} · {entry.disposition === 'CASH_REFUND' ? 'Cash refund' : 'Credit note'} · Return LKR {entry.totalValue}{entry.disposition === 'CASH_REFUND' ? entry.cashReview ? ` · Cash received LKR ${entry.cashReview.cashAmount} · Credit LKR ${remainingReturnCredit(entry.totalValue, entry.cashReview.cashAmount)}` : ' · Cash amount needs confirmation' : ''}</p>)}
            <h4>Payment and credit allocations</h4>
            {accountQuery.data.allocations.map((entry) => <div key={entry.id}>
              <p>{entry.purchase.invoiceNumber} · LKR {entry.amount} · {entry.paymentId ? 'Payment' : 'Return credit'} · {entry.createdAt.slice(0, 10)} by {entry.createdBy.name}{entry.reversedAt ? ` · Reversed ${entry.reversedAt.slice(0, 10)} by ${entry.reversedBy?.name ?? 'Unknown'}: ${entry.reversalReason}` : ''}</p>
              {canManage && entry.paymentId && !entry.reversedAt && <form onSubmit={(event) => {
                event.preventDefault()
                reverseAllocation.mutate({ id: entry.id, reason: String(new FormData(event.currentTarget).get('reason')) })
              }}>
                <label>Reason for reversing<input name="reason" required /></label>
                <Button type="submit" variant="secondary" disabled={reverseAllocation.isPending}>Reverse allocation</Button>
              </form>}
            </div>)}
            {accountQuery.data.returns.filter((entry) => entry.disposition === 'CASH_REFUND' && !entry.allocationManaged && !entry.cashReview).map((entry) =>
              <form key={entry.id} onSubmit={(event) => {
                event.preventDefault()
                reviewRefund.mutate({ id: entry.id, cashReceived: String(new FormData(event.currentTarget).get('cashReceived')) })
              }}>
                <h4>Confirm older refund: {entry.returnDate.slice(0, 10)} · LKR {entry.totalValue}</h4>
                <label>Cash received<input name="cashReceived" inputMode="decimal" required /></label>
                <Button type="submit" disabled={!canManage || reviewRefund.isPending}>Confirm cash received</Button>
              </form>)}
            {accountQuery.data.ledger.slice(-10).reverse().map((entry) =>
              <p key={entry.id}>{entry.entryType} · {entry.referenceNo} · Debit {entry.debit} · Credit {entry.credit} · Balance {entry.runningBalance}</p>)}
          </div>}
      </>}

      {tab === 'purchases' && <div>
        <div className="section-heading"><div><p className="eyebrow">PURCHASE RECORDS</p><h2>Purchases</h2></div></div>
        {canManage && <form className="staff-form mb-4" onSubmit={submitPurchase}>
          <h3>Save a purchase draft</h3>
          <label>Dealer<select name="dealerId" required>{dealersQuery.data?.dealers.map((dealer) => <option key={dealer.id} value={dealer.id}>{dealer.name}</option>)}</select></label>
          <label>Invoice number<input name="invoiceNumber" required /></label>
          <label>Purchase date<input name="purchaseDate" type="date" defaultValue={today()} required /></label>
          <label>Product<select name="productId" required>{productsQuery.data?.products.map((product) => <option key={product.id} value={product.id}>{product.name}{product.sku ? ` · ${product.sku}` : ''}</option>)}</select></label>
          <label>Quantity<input name="quantity" inputMode="decimal" defaultValue="1" required /></label>
          <label>Unit cost<input name="unitCost" inputMode="decimal" required /></label>
          <label>Expiry date (if the product tracks expiry)<input name="expiryDate" type="date" /></label>
          <label>Batch code (if available)<input name="batchCode" /></label>
          <label>Payment<select value={paymentChoice} onChange={(event) => setPaymentChoice(event.target.value as typeof paymentChoice)}>
            <option value="PAID_IN_FULL">Paid in full</option>
            <option value="PARTIALLY_PAID">Partially paid</option>
            <option value="CREDIT">Credit (pay later)</option>
          </select></label>
          {paymentChoice === 'PARTIALLY_PAID' && <label>Amount paid<input name="amountPaid" inputMode="decimal" required /></label>}
          {paymentChoice !== 'PAID_IN_FULL' && <label>Due date<input name="dueDate" type="date" required /></label>}
          <label>Notes<input name="notes" /></label>
          <Button className="primary-button" type="submit" disabled={createPurchase.isPending}>Save purchase</Button>
        </form>}
        <label>Payment status <select value={purchaseFilter} onChange={(event) => setPurchaseFilter(event.target.value as typeof purchaseFilter)}>
          <option value="ALL">All</option><option value="UNPAID">Unpaid</option><option value="PARTIALLY_PAID">Partially paid</option>
          <option value="PAID">Paid</option><option value="OVERDUE">Overdue</option>
        </select></label>
        <label>Search purchases<input value={purchaseSearch} onChange={(event) => setPurchaseSearch(event.target.value)} placeholder="Dealer or invoice number" /></label>
        <div className="staff-list">
          {purchasesQuery.data?.purchases.filter((purchase) =>
            (purchaseFilter === 'ALL' || (purchaseFilter === 'OVERDUE' ? purchase.isOverdue : purchase.paymentStatus === purchaseFilter))
            && `${purchase.dealer.name} ${purchase.invoiceNumber}`.toLowerCase().includes(purchaseSearch.toLowerCase()),
          ).sort((a, b) => Number(b.isOverdue) - Number(a.isOverdue)
            || (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999')).map((purchase) =>
            <article className="staff-row" key={purchase.id}>
              <div><h3>{purchase.dealer.name} · {purchase.invoiceNumber}</h3><p>{purchase.purchaseDate.slice(0, 10)} · {purchase.status} · {purchase.paymentStatus}{purchase.isOverdue ? ' · Overdue' : ''}</p>
                <p>{purchase.dueDate ? `Due: ${purchase.dueDate.slice(0, 10)}` : purchase.status === 'RECEIVED' && isPositiveMoney(purchase.outstandingAmount) ? 'Due date required' : 'No due date'} · Remaining: LKR {purchase.outstandingAmount}</p></div>
              <strong>Total LKR {purchase.grandTotal}</strong>
              {canManage && purchase.status === 'DRAFT' &&
                <form onSubmit={(event) => {
                  event.preventDefault()
                  const form = new FormData(event.currentTarget)
                  const choice = receiveChoices[purchase.id] || undefined
                  receivePurchase.mutate({
                    purchaseId: purchase.id,
                    ...(draftDueDates[purchase.id] ? { dueDate: draftDueDates[purchase.id] } : {}),
                    ...(choice ? { paymentChoice: choice, amountPaid: choice === 'PARTIALLY_PAID' ? String(form.get('amountPaid')) : '0' } : {}),
                    paymentMethod: String(form.get('paymentMethod')),
                  })
                }}>
                  {!purchase.dueDate && <label>Due date, if money is owed<input type="date" value={draftDueDates[purchase.id] ?? ''} onChange={(event) => setDraftDueDates((current) => ({ ...current, [purchase.id]: event.target.value }))} /></label>}
                  <label>Payment when receiving<select value={receiveChoices[purchase.id] ?? ''} onChange={(event) => setReceiveChoices((current) => ({ ...current, [purchase.id]: event.target.value }))}><option value="">Use saved payment</option><option value="PAID_IN_FULL">Paid in full</option><option value="PARTIALLY_PAID">Partially paid</option><option value="CREDIT">Credit (pay later)</option></select></label>
                  {receiveChoices[purchase.id] === 'PARTIALLY_PAID' && <label>Amount paid<input name="amountPaid" inputMode="decimal" required /></label>}
                  <label>Payment method<select name="paymentMethod"><option value="CASH">Cash</option><option value="BANK_TRANSFER">Bank transfer</option></select></label>
                  <Button type="submit" className="primary-button" disabled={receivePurchase.isPending}>Receive goods</Button>
                </form>}
            </article>)}
        </div>
        {!canManage && <p className="form-error">Only owners and shop managers can create or receive purchases.</p>}
      </div>}

      {tab === 'payments' && <>
        {canManage && <form className="staff-form mb-4" onSubmit={submitPayment}>
          <h3>Record dealer payment</h3>
          <label>Dealer<select name="dealerId" required>{dealersQuery.data?.dealers.filter((dealer) => dealer.active).map((dealer) => <option key={dealer.id} value={dealer.id}>{dealer.name}</option>)}</select></label>
          <label>Payment date<input name="paymentDate" type="date" defaultValue={today()} required /></label>
          <label>Amount<input name="amount" inputMode="decimal" required /></label>
          <label>Method<select name="method"><option value="CASH">Cash</option><option value="BANK_TRANSFER">Bank transfer</option></select></label>
          <label>Reference<input name="reference" /></label>
          <label>Notes<input name="notes" /></label>
          <Button className="primary-button" type="submit" disabled={recordPayment.isPending}>Record payment</Button>
        </form>}
        <div className="staff-list">{paymentsQuery.data?.payments.map((payment) =>
          <article className="staff-row" key={payment.id}><div><h3>{payment.dealer.name}</h3><p>{payment.method} · {payment.reference ?? '-'}{payment.chequeOutcome ? ` · ${payment.chequeOutcome === 'NEEDS_REVIEW' ? 'Needs review' : payment.chequeOutcome}` : ''}</p></div><strong>LKR {payment.amount}</strong></article>)}</div>
      </>}

      {tab === 'cheques' && <>
        {canManage && <form className="staff-form mb-4" onSubmit={submitCheque}>
          <h3>Add a cheque</h3>
          <label>Dealer<select name="dealerId" value={chequeDealerId} onChange={(event) => setChequeDealerId(event.target.value)} required><option value="">Choose dealer</option>{dealersQuery.data?.dealers.filter((dealer) => dealer.active).map((dealer) => <option key={dealer.id} value={dealer.id}>{dealer.name}</option>)}</select></label>
          <label>Apply to purchase first (optional)<select name="purchaseId"><option value="">Oldest purchase first</option>{purchasesQuery.data?.purchases.filter((purchase) => purchase.dealer.id === chequeDealerId && purchase.status === 'RECEIVED' && isPositiveMoney(purchase.outstandingAmount)).map((purchase) => <option key={purchase.id} value={purchase.id}>{purchase.invoiceNumber} · LKR {purchase.outstandingAmount}</option>)}</select></label>
          <label>Cheque number<input name="chequeNumber" required /></label>
          <label>Bank name<input name="bankName" required /></label>
          <label>Cheque date<input name="chequeDate" type="date" defaultValue={today()} required /></label>
          <label>Amount<input name="amount" inputMode="decimal" required /></label>
          <label>Notes<input name="notes" /></label>
          <Button className="primary-button" type="submit" disabled={recordCheque.isPending}>Add pending cheque</Button>
        </form>}
        <div className="staff-list">{chequesQuery.data?.cheques.map((cheque) =>
          <article className="staff-row" key={cheque.id}>
            <div><h3>{cheque.dealer.name} · {cheque.chequeNumber}</h3><p>{cheque.bankName} · {cheque.status}</p></div>
            <strong>LKR {cheque.amount}</strong>
            {canManage && (cheque.status === 'PENDING' || cheque.status === 'CLEARED') && <div className="flex gap-2">
              {cheque.status === 'PENDING' && <Button type="button" onClick={() => { if (window.confirm('Clear this cheque?')) changeCheque.mutate({ id: cheque.id, status: 'CLEARED' }) }}>Clear</Button>}
              <Button type="button" variant="secondary" onClick={() => { if (window.confirm('Mark this cheque as bounced?')) changeCheque.mutate({ id: cheque.id, status: 'BOUNCED' }) }}>Bounced</Button>
              <Button type="button" variant="secondary" onClick={() => { if (window.confirm('Cancel this cheque?')) changeCheque.mutate({ id: cheque.id, status: 'CANCELLED' }) }}>Cancel</Button>
            </div>}
          </article>)}</div>
      </>}

      {tab === 'returns' && <div>
        {canManage && <form className="staff-form mb-4" onSubmit={submitReturn}>
          <h3>Record purchase return</h3>
          <label>Purchase<select name="purchaseId" value={returnPurchaseId} onChange={(event) => setReturnPurchaseId(event.target.value)} required><option value="">Choose purchase</option>{purchasesQuery.data?.purchases.filter((purchase) => purchase.status === 'RECEIVED').map((purchase) => <option key={purchase.id} value={purchase.id}>{purchase.dealer.name} · {purchase.invoiceNumber}</option>)}</select></label>
          <label>Purchase line<select name="purchaseLineId" required>{purchasesQuery.data?.purchases.find((purchase) => purchase.id === returnPurchaseId)?.lines.map((line) => <option key={line.id} value={line.id}>{line.productName} · Cost LKR {line.unitCost}</option>)}</select></label>
          <label>Return quantity<input name="quantity" inputMode="decimal" defaultValue="1" required /></label>
          <label>Return date<input name="returnDate" type="date" defaultValue={today()} required /></label>
          <label>Reason<input name="reason" required /></label>
          <label>Disposition<select name="disposition" value={returnDisposition} onChange={(event) => setReturnDisposition(event.target.value as typeof returnDisposition)}><option value="CREDIT_NOTE">Dealer credit note</option><option value="CASH_REFUND">Cash refund</option></select></label>
          {returnDisposition === 'CASH_REFUND' && <label>Cash received<input name="cashReceived" inputMode="decimal" required /></label>}
          <label>Credit note number<input name="creditNoteNumber" /></label>
          <Button className="primary-button" type="submit" disabled={createReturn.isPending}>Record return</Button>
        </form>}
        <div className="staff-list">
        {returnsQuery.data?.returns.map((item) =>
          <article className="staff-row" key={item.id}>
            <div><h3>{item.dealer.name}</h3><p>{item.reason} · {item.disposition}</p></div>
            <strong>LKR {item.totalValue}</strong>
          </article>)}
        </div>
      </div>}
    </section>
  )
}
