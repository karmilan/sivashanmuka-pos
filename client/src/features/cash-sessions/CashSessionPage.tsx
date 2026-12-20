import { useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Role, ShopDto, UserDto } from '../../../../shared/api'
import { Button } from '../../components/ui/button'
import { ApiClientError, apiRequest } from '../../lib/api'
import { formatLkrCents, parseMoneyCents } from '../pos/money'

type OpenSession = { id: string; cashierId: string; cashierName: string }
type Cashier = { id: string; name: string }
type Movement = { id: string; type: 'ADDITION' | 'REMOVAL' | 'EXPENSE'; amount: string; reason: string; createdAt: string; actorName: string }
type CashSession = OpenSession & {
  openingFloat: string
  openedAt: string
  closedAt: string | null
  cashReceived: string
  changeReturned: string
  additions: string
  removals: string
  expenses: string
  expectedCash: string
  closingCountedCash: string | null
  closingVariance: string | null
  movements: Movement[]
}
type MovementType = 'CASH_ADDITION' | 'CASH_REMOVAL' | 'CASH_EXPENSE'
type Notice = { error: boolean; text: string }

function errorMessage(error: unknown): string {
  if (!(error instanceof ApiClientError)) return 'Connection lost. Check your connection and try again.'
  if (error.status === 401) return 'Your session has expired. Sign in again.'
  if (error.status === 403) return 'You do not have permission for this action.'
  return error.message
}

function isUncertain(error: unknown): boolean {
  return !(error instanceof ApiClientError) || error.status >= 500 || error.status === 408
}

function amountCents(amount: string): bigint | null {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(amount)
  if (!match) return null
  const cents = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0') || '0')
  return match[1] ? -cents : cents
}

function displayAmount(amount: string): string {
  const cents = amountCents(amount)
  if (cents === null) return 'Unavailable'
  return cents < 0n ? `−${formatLkrCents(-cents)}` : formatLkrCents(cents)
}

function displayTime(value: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Colombo',
  }).format(new Date(value))
}

export function CashSessionPage({ shop, user }: {
  shop: ShopDto & { role: Role }
  user: Pick<UserDto, 'id' | 'name'>
}) {
  const queryClient = useQueryClient()
  const actionRef = useRef(false)
  const [selectedId, setSelectedId] = useState('')
  const [opening, setOpening] = useState(false)
  const [targetCashierId, setTargetCashierId] = useState('')
  const [openingFloat, setOpeningFloat] = useState('')
  const [openingReason, setOpeningReason] = useState('')
  const [movementType, setMovementType] = useState<MovementType | ''>('')
  const [movementAmount, setMovementAmount] = useState('')
  const [movementReason, setMovementReason] = useState('')
  const [closing, setClosing] = useState(false)
  const [countedCash, setCountedCash] = useState('')
  const [closeReason, setCloseReason] = useState('')
  const [varianceReason, setVarianceReason] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [confirmedExpected, setConfirmedExpected] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const canChooseCashier = shop.role !== 'CASHIER'
  const base = `/shops/${shop.id}/cash-sessions`
  const headers = { 'X-Shop-Id': shop.id }

  const openSessions = useQuery({
    queryKey: ['open-cash-sessions', shop.id, user.id],
    queryFn: () => apiRequest<{ cashSessions: OpenSession[] }>(base, { headers }),
    retry: false,
    refetchOnMount: 'always',
  })
  const cashiers = useQuery({
    queryKey: ['cash-session-cashiers', shop.id],
    queryFn: () => apiRequest<{ cashiers: Cashier[] }>(`${base}/cashiers`, { headers }),
    enabled: canChooseCashier && opening,
    retry: false,
  })
  const currentId = selectedId || openSessions.data?.cashSessions[0]?.id || ''
  const summary = useQuery({
    queryKey: ['cash-session-summary', shop.id, user.id, currentId],
    queryFn: () => apiRequest<{ cashSession: CashSession }>(`${base}/${currentId}`, { headers }),
    enabled: Boolean(currentId),
    retry: false,
    refetchOnMount: 'always',
  })
  const current = summary.data?.cashSession
  const selectedOpen = openSessions.data?.cashSessions.find((session) => session.cashierId === targetCashierId)
  const counted = parseMoneyCents(countedCash.trim())
  const expected = current ? amountCents(current.expectedCash) : null
  const difference = counted !== null && expected !== null ? counted - expected : null
  const onBehalf = Boolean(current && current.cashierId !== user.id)

  async function refreshSessions() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['open-cash-sessions', shop.id] }),
      queryClient.invalidateQueries({ queryKey: ['cash-session-summary', shop.id, user.id] }),
    ])
  }

  const openSession = useMutation({
    mutationFn: () => apiRequest<{ cashSession: { id: string } }>(base, {
      method: 'POST', headers,
      body: JSON.stringify({
        openingFloat: openingFloat.trim(),
        ...(canChooseCashier && { targetCashierId, reason: openingReason.trim() }),
      }),
    }),
    onSuccess: async (result) => {
      setSelectedId(result.cashSession.id)
      setOpening(false)
      setOpeningFloat('')
      setOpeningReason('')
      setNotice({ error: false, text: 'Cash session opened.' })
      await refreshSessions()
    },
    onError: async (error) => {
      if (error instanceof ApiClientError && error.code === 'CASH_SESSION_ALREADY_OPEN') {
        const result = await openSessions.refetch()
        const existing = result.data?.cashSessions.find((session) =>
          session.cashierId === (canChooseCashier ? targetCashierId : user.id))
        if (existing) {
          setSelectedId(existing.id)
          setOpening(false)
          setNotice({ error: false, text: 'This cashier already has an open cash session.' })
          return
        }
      }
      if (isUncertain(error)) {
        setUncertain(true)
        setNotice({ error: true, text: 'The result could not be confirmed. Check the latest session before trying again.' })
      } else setNotice({ error: true, text: errorMessage(error) })
    },
  })
  const saveMovement = useMutation({
    mutationFn: () => apiRequest(`${base}/${currentId}/movements`, {
      method: 'POST', headers,
      body: JSON.stringify({ type: movementType, amount: movementAmount.trim(), reason: movementReason.trim() }),
    }),
    onSuccess: async () => {
      setMovementType('')
      setMovementAmount('')
      setMovementReason('')
      setNotice({ error: false, text: 'Cash movement recorded.' })
      await refreshSessions()
    },
    onError: (error) => {
      if (isUncertain(error)) {
        setUncertain(true)
        setNotice({ error: true, text: 'The result could not be confirmed. Check recent cash movements before trying again.' })
      } else setNotice({ error: true, text: errorMessage(error) })
      void refreshSessions()
    },
  })
  const closeSession = useMutation({
    mutationFn: () => apiRequest(`${base}/${currentId}/close`, {
      method: 'POST', headers,
      body: JSON.stringify({
        countedCash: countedCash.trim(),
        ...(onBehalf && { reason: closeReason.trim() }),
        ...(difference !== null && difference !== 0n && varianceReason.trim() && { varianceReason: varianceReason.trim() }),
      }),
    }),
    onSuccess: async () => {
      setSelectedId(currentId)
      setClosing(false)
      setConfirming(false)
      setNotice({ error: false, text: 'Cash session closed. The final summary is shown below.' })
      await refreshSessions()
    },
    onError: (error) => {
      setConfirming(false)
      if (error instanceof ApiClientError && error.code === 'CASH_SESSION_ALREADY_CLOSED') {
        setSelectedId(currentId)
      }
      if (isUncertain(error)) {
        setSelectedId(currentId)
        setUncertain(true)
        setNotice({ error: true, text: 'The result could not be confirmed. Check the session status before trying again.' })
      } else setNotice({ error: true, text: errorMessage(error) })
      void refreshSessions()
    },
  })
  const busy = openSession.isPending || saveMovement.isPending || closeSession.isPending

  function runAction(action: (done: () => void) => void) {
    if (actionRef.current || busy || uncertain) return
    actionRef.current = true
    action(() => { actionRef.current = false })
  }

  function submitOpen(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (parseMoneyCents(openingFloat.trim()) === null || (canChooseCashier && (!targetCashierId || !openingReason.trim()))) return
    if (selectedOpen) {
      setSelectedId(selectedOpen.id)
      setOpening(false)
      setNotice({ error: false, text: 'This cashier already has an open cash session.' })
      return
    }
    setNotice(null)
    runAction((done) => openSession.mutate(undefined, { onSettled: done }))
  }

  function submitMovement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    const amount = parseMoneyCents(movementAmount.trim())
    if (!movementType || amount === null || amount <= 0n || !movementReason.trim()) return
    setNotice(null)
    runAction((done) => saveMovement.mutate(undefined, { onSettled: done }))
  }

  function submitClose(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (counted === null || difference === null || (onBehalf && !closeReason.trim())
      || (difference !== 0n && !varianceReason.trim())) return
    if (!confirming || confirmedExpected !== current?.expectedCash) {
      setConfirming(true)
      setConfirmedExpected(current?.expectedCash ?? '')
      return
    }
    setNotice(null)
    runAction((done) => closeSession.mutate(undefined, { onSettled: done }))
  }

  async function checkLatest() {
    const list = await openSessions.refetch()
    const detail = currentId ? await summary.refetch() : null
    if (list.isError || detail?.isError) {
      setNotice({ error: true, text: 'Could not check the latest session. Check your connection and try again.' })
      return
    }
    setUncertain(false)
    setNotice({ error: false, text: 'Latest session information loaded. Check it before making another change.' })
  }

  return (
    <section className="workspace-section cash-session-page" aria-labelledby="cash-session-heading">
      <div className="section-heading">
        <div><p className="eyebrow">{shop.name}</p><h2 id="cash-session-heading">Cash Session</h2></div>
        <Button type="button" variant="secondary" className="min-h-12" disabled={busy || openSessions.isFetching}
          onClick={() => { void checkLatest() }}>Check latest</Button>
      </div>
      {notice && <p className={notice.error ? 'form-error' : 'form-success'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
      {uncertain && <p className="form-error">Use “Check latest” and review the session before continuing.</p>}
      {openSessions.isPending && <p role="status">Loading cash sessions…</p>}
      {openSessions.isError && <p className="form-error" role="alert">{errorMessage(openSessions.error)}</p>}
      {openSessions.data && !openSessions.isError && (
        <>
          {canChooseCashier && openSessions.data.cashSessions.length > 0 && (
            <div className="product-form-field cash-session-select">
              <label htmlFor="cash-session-select">Open cash sessions</label>
              <select id="cash-session-select" className="min-h-12" value={current?.closedAt ? '' : currentId}
                disabled={busy || uncertain} onChange={(event) => {
                  setSelectedId(event.target.value)
                  setClosing(false)
                  setConfirming(false)
                  setMovementType('')
                  setNotice(null)
                }}>
                {current?.closedAt && <option value="">Closed session shown below</option>}
                {openSessions.data.cashSessions.map((session) => <option key={session.id} value={session.id}>{session.cashierName}</option>)}
              </select>
            </div>
          )}
          {!opening && (canChooseCashier || !currentId || Boolean(current?.closedAt)) && (
            <Button type="button" className="min-h-12" disabled={busy || uncertain} onClick={() => {
              setOpening(true)
              setClosing(false)
              setMovementType('')
              setTargetCashierId('')
              setSubmitted(false)
              setNotice(null)
            }}>Open Cash Session</Button>
          )}
          {opening && (
            <form className="cash-session-form product-form" onSubmit={submitOpen} noValidate>
              <h3>Open Cash Session</h3>
              {canChooseCashier && (
                <div className="product-form-field">
                  <label htmlFor="cashier-select">Cashier *</label>
                  {cashiers.isPending && <p role="status">Loading cashiers…</p>}
                  {cashiers.isError && <p className="form-error" role="alert">{errorMessage(cashiers.error)}</p>}
                  {cashiers.data?.cashiers.length === 0 && <p className="muted">No active cashiers are assigned to this shop.</p>}
                  <select id="cashier-select" className="min-h-12" value={targetCashierId}
                    disabled={busy || uncertain || cashiers.isPending || cashiers.isError}
                    onChange={(event) => {
                      const id = event.target.value
                      setTargetCashierId(id)
                      const existing = openSessions.data.cashSessions.find((session) => session.cashierId === id)
                      if (existing) {
                        setSelectedId(existing.id)
                        setOpening(false)
                        setNotice({ error: false, text: 'This cashier already has an open cash session.' })
                      }
                    }}>
                    <option value="">Choose a cashier</option>
                    {cashiers.data?.cashiers.map((cashier) => <option key={cashier.id} value={cashier.id}>{cashier.name}</option>)}
                  </select>
                  {submitted && !targetCashierId && <span className="form-error">Choose a cashier.</span>}
                </div>
              )}
              <div className="product-form-field">
                <label htmlFor="starting-cash">Starting cash (LKR) *</label>
                <input id="starting-cash" className="min-h-12" inputMode="decimal" maxLength={13} value={openingFloat}
                  disabled={busy || uncertain} onChange={(event) => setOpeningFloat(event.target.value)} />
                {submitted && parseMoneyCents(openingFloat.trim()) === null && <span className="form-error">Enter a valid amount. Zero is allowed.</span>}
              </div>
              {canChooseCashier && <div className="product-form-field">
                <label htmlFor="opening-reason">Reason for opening for this cashier *</label>
                <input id="opening-reason" className="min-h-12" maxLength={500} value={openingReason}
                  disabled={busy || uncertain} onChange={(event) => setOpeningReason(event.target.value)} />
                {submitted && !openingReason.trim() && <span className="form-error">Enter a reason.</span>}
              </div>}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" className="min-h-12" disabled={busy || uncertain}>Open Cash Session</Button>
                <Button type="button" variant="secondary" className="min-h-12" disabled={busy} onClick={() => setOpening(false)}>Cancel</Button>
              </div>
            </form>
          )}
          {!currentId && !opening && <p className="muted mt-4">No open cash session. Open one before taking cash payments.</p>}
        </>
      )}
      {currentId && summary.isPending && <p role="status">Loading session details…</p>}
      {summary.isError && <p className="form-error" role="alert">{errorMessage(summary.error)}</p>}
      {current && !summary.isError && (
        <article className="cash-session-summary">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3>{current.cashierName}</h3>
            <strong className={current.closedAt ? 'cash-session-closed' : 'cash-session-open'}>{current.closedAt ? 'Closed' : 'Open'}</strong>
          </div>
          <p>Opened: {displayTime(current.openedAt)}</p>
          <dl className="cash-session-amounts">
            <div><dt>Starting cash</dt><dd>{displayAmount(current.openingFloat)}</dd></div>
            <div><dt>Cash received from sales</dt><dd>{displayAmount(current.cashReceived)}</dd></div>
            <div><dt>Change given to customers</dt><dd>{displayAmount(current.changeReturned)}</dd></div>
            <div><dt>Cash added</dt><dd>{displayAmount(current.additions)}</dd></div>
            <div><dt>Cash removed</dt><dd>{displayAmount(current.removals)}</dd></div>
            <div><dt>Cash expenses</dt><dd>{displayAmount(current.expenses)}</dd></div>
            <div className="cash-session-total"><dt>Expected cash</dt><dd>{displayAmount(current.expectedCash)}</dd></div>
            {current.closedAt && current.closingCountedCash !== null && current.closingVariance !== null && <>
              <div><dt>Actual cash counted</dt><dd>{displayAmount(current.closingCountedCash)}</dd></div>
              <div><dt>Difference</dt><dd>{displayAmount(current.closingVariance)}</dd></div>
            </>}
          </dl>
          {current.movements.length > 0 && <>
            <h4>Cash added, removed or spent</h4>
            <ul className="cash-session-movements">
              {current.movements.map((movement) => <li key={movement.id}>
                <strong>{movement.type === 'ADDITION' ? 'Cash added' : movement.type === 'REMOVAL' ? 'Cash removed' : 'Cash expense'}: {displayAmount(movement.amount)}</strong>
                <span>{movement.reason} · {movement.actorName} · {displayTime(movement.createdAt)}</span>
              </li>)}
            </ul>
          </>}
          {!current.closedAt && !opening && !closing && !movementType && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" className="min-h-12" disabled={busy || uncertain || summary.isFetching}
                onClick={() => { setMovementType('CASH_ADDITION'); setSubmitted(false); setNotice(null) }}>Add or Remove Cash</Button>
              <Button type="button" className="min-h-12" disabled={busy || uncertain || summary.isFetching}
                onClick={() => {
                  setClosing(true)
                  setCountedCash('')
                  setCloseReason('')
                  setVarianceReason('')
                  setConfirming(false)
                  setSubmitted(false)
                  setNotice(null)
                  void summary.refetch()
                }}>Close Cash Session</Button>
            </div>
          )}
          {movementType && !current.closedAt && <form className="cash-session-form product-form" onSubmit={submitMovement} noValidate>
            <h3>Add or Remove Cash</h3>
            <div className="product-form-field"><label htmlFor="cash-movement-type">What happened?</label>
              <select id="cash-movement-type" className="min-h-12" value={movementType} disabled={busy || uncertain}
                onChange={(event) => setMovementType(event.target.value as MovementType)}>
                <option value="CASH_ADDITION">Cash added</option><option value="CASH_REMOVAL">Cash removed</option><option value="CASH_EXPENSE">Cash expense</option>
              </select>
            </div>
            <div className="product-form-field"><label htmlFor="cash-movement-amount">Amount (LKR) *</label>
              <input id="cash-movement-amount" className="min-h-12" inputMode="decimal" maxLength={13}
                value={movementAmount} disabled={busy || uncertain} onChange={(event) => setMovementAmount(event.target.value)} />
              {submitted && (parseMoneyCents(movementAmount.trim()) === null || parseMoneyCents(movementAmount.trim()) === 0n)
                && <span className="form-error">Enter an amount greater than zero.</span>}
            </div>
            <div className="product-form-field"><label htmlFor="cash-movement-reason">Reason *</label>
              <input id="cash-movement-reason" className="min-h-12" maxLength={500} value={movementReason}
                disabled={busy || uncertain} onChange={(event) => setMovementReason(event.target.value)} />
              {submitted && !movementReason.trim() && <span className="form-error">Enter a reason.</span>}
            </div>
            <div className="flex flex-wrap gap-2"><Button type="submit" className="min-h-12" disabled={busy || uncertain}>Save</Button>
              <Button type="button" variant="secondary" className="min-h-12" disabled={busy}
                onClick={() => { setMovementType(''); setMovementAmount(''); setMovementReason('') }}>Cancel</Button></div>
          </form>}
          {closing && !current.closedAt && <form className="cash-session-form product-form" onSubmit={submitClose} noValidate>
            <h3>Close Cash Session</h3>
            <p>Count the cash in the drawer before closing.</p>
            <div className="product-form-field"><label htmlFor="counted-cash">Actual cash counted (LKR) *</label>
              <input id="counted-cash" className="min-h-12" inputMode="decimal" maxLength={13} value={countedCash}
                disabled={busy || uncertain} onChange={(event) => { setCountedCash(event.target.value); setConfirming(false) }} />
              {submitted && counted === null && <span className="form-error">Enter the cash counted. Zero is allowed.</span>}
            </div>
            {counted !== null && difference !== null && <>
              <p>Expected: {displayAmount(current.expectedCash)} · Counted: {formatLkrCents(counted)} · Difference: {difference < 0n ? `−${formatLkrCents(-difference)}` : formatLkrCents(difference)}</p>
              <p className="muted">The final amounts are checked when the session is closed.</p>
            </>}
            {difference !== null && difference !== 0n && <div className="product-form-field">
              <label htmlFor="difference-reason">Reason for the difference *</label>
              <input id="difference-reason" className="min-h-12" maxLength={500} value={varianceReason} disabled={busy || uncertain}
                onChange={(event) => { setVarianceReason(event.target.value); setConfirming(false) }} />
              {submitted && !varianceReason.trim() && <span className="form-error">Enter a reason for the difference.</span>}
            </div>}
            {onBehalf && <div className="product-form-field"><label htmlFor="close-reason">Reason for closing for this cashier *</label>
              <input id="close-reason" className="min-h-12" maxLength={500} value={closeReason} disabled={busy || uncertain}
                onChange={(event) => { setCloseReason(event.target.value); setConfirming(false) }} />
              {submitted && !closeReason.trim() && <span className="form-error">Enter a reason.</span>}
            </div>}
            {confirming && <p role="status">Please confirm: this session cannot be reopened after closing.</p>}
            <div className="flex flex-wrap gap-2"><Button type="submit" className="min-h-12" disabled={busy || uncertain || summary.isFetching}>
              {confirming ? 'Confirm Close Cash Session' : 'Close Cash Session'}</Button>
              <Button type="button" variant="secondary" className="min-h-12" disabled={busy}
                onClick={() => { setClosing(false); setConfirming(false) }}>Cancel</Button></div>
          </form>}
        </article>
      )}
    </section>
  )
}
