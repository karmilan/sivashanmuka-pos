import { formatRs, formatStockQty, getPaymentMethodLabel, getUnitLabel } from '../../lib/format'
import type { CheckoutResult } from './checkout'
import { getShopReceiptHeader, receiptConfig, type ReceiptPaperWidth } from './receipt-config'

const pageStyleElementId = 'thermal-receipt-page-style'

/**
 * Ensures the browser print engine receives an exact @page size matching the
 * selected thermal roll width (80mm or 58mm) with zero margins and auto height.
 */
export function applyThermalPageWidth(width: ReceiptPaperWidth): void {
  if (typeof document === 'undefined') return
  let styleEl = document.getElementById(pageStyleElementId) as HTMLStyleElement | null
  if (!styleEl) {
    styleEl = document.createElement('style')
    styleEl.id = pageStyleElementId
    document.head.appendChild(styleEl)
  }
  styleEl.textContent = `@media print { @page { size: ${width} auto; margin: 0; } }`
}

function formatColomboDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Colombo',
  }).format(date)
}

export type ThermalReceiptProps = {
  result: CheckoutResult
  shopName: string
  shopCode?: string
  cashierName?: string
  paperWidth?: ReceiptPaperWidth
  isCopy?: boolean
  isPreview?: boolean
}

/**
 * Pure black-and-white thermal receipt view (80mm or 58mm).
 * Displays saved sale values verbatim — never recalculates totals, subtotals, or change.
 */
export function ThermalReceipt({
  result,
  shopName,
  shopCode,
  cashierName,
  paperWidth = receiptConfig.defaultPaperWidth,
  isCopy = false,
  isPreview = false,
}: ThermalReceiptProps) {
  const { sale, receipt } = result
  const header = getShopReceiptHeader(shopName, shopCode)
  const savedSubtotal = sale.subtotal ?? receipt.subtotal
  const amountReceived = sale.payment.method === 'CASH'
    ? sale.payment.cashReceived
    : sale.payment.paidAmount ?? null

  return (
    <article
      className={`thermal-receipt thermal-w-${paperWidth === '58mm' ? '58' : '80'}`}
      aria-label={`Receipt #${sale.receiptNumber}`}
    >
      {isPreview && (
        <div className="thermal-banner">
          TEST PREVIEW — NOT A REAL SALE
        </div>
      )}
      {isCopy && (
        <div className="thermal-copy-banner">
          *** COPY ***
        </div>
      )}

      <header className="thermal-header">
        <div className="thermal-shop-name">{shopName}</div>
        {header.address && <div className="thermal-shop-line">{header.address}</div>}
        {header.phone && <div className="thermal-shop-line">Tel: {header.phone}</div>}
      </header>

      <div className="thermal-rule" />

      <dl className="thermal-meta">
        <div>
          <dt>Bill No:</dt>
          <dd className="tabular-nums">#{sale.receiptNumber}</dd>
        </div>
        <div>
          <dt>Date:</dt>
          <dd className="tabular-nums">{formatColomboDateTime(sale.createdAt)}</dd>
        </div>
        {cashierName && (
          <div>
            <dt>Cashier:</dt>
            <dd>{cashierName}</dd>
          </div>
        )}
      </dl>

      <div className="thermal-rule" />

      <div className="thermal-items-head" aria-hidden="true">
        <span>Item / Qty × Price</span>
        <span>Amount</span>
      </div>

      <div className="thermal-rule-thin" />

      <ul className="thermal-items">
        {receipt.items.map((item, index) => (
          <li className="thermal-item" key={`${item.productName}-${index}`}>
            <div className="thermal-item-name">{item.productName}</div>
            <div className="thermal-item-detail">
              <span className="tabular-nums">
                {formatStockQty(item.quantity)} {getUnitLabel(item.baseUnit)} × {formatRs(item.unitPrice)}
              </span>
              <span className="thermal-item-total tabular-nums">
                {formatRs(item.lineTotal)}
              </span>
            </div>
          </li>
        ))}
      </ul>

      <div className="thermal-rule" />

      <dl className="thermal-totals">
        {savedSubtotal !== undefined && (
          <div className="thermal-row">
            <dt>Subtotal</dt>
            <dd className="tabular-nums">{formatRs(savedSubtotal)}</dd>
          </div>
        )}
        <div className="thermal-total-row">
          <dt>TOTAL</dt>
          <dd className="tabular-nums">{formatRs(sale.total)}</dd>
        </div>
      </dl>

      <div className="thermal-rule-thin" />

      <dl className="thermal-payment">
        <div className="thermal-row">
          <dt>Payment</dt>
          <dd>{getPaymentMethodLabel(sale.payment.method)}</dd>
        </div>
        {amountReceived !== null && (
          <div className="thermal-row">
            <dt>{sale.payment.method === 'CASH' ? 'Cash Received' : 'Amount Paid'}</dt>
            <dd className="tabular-nums">{formatRs(amountReceived)}</dd>
          </div>
        )}
        {sale.payment.method === 'CASH' && sale.payment.changeGiven !== null && (
          <div className="thermal-row thermal-change-row">
            <dt>Change</dt>
            <dd className="tabular-nums">{formatRs(sale.payment.changeGiven)}</dd>
          </div>
        )}
        {sale.payment.reference && (
          <div className="thermal-row">
            <dt>Ref</dt>
            <dd className="thermal-break">{sale.payment.reference}</dd>
          </div>
        )}
      </dl>

      <div className="thermal-rule" />

      <footer className="thermal-footer">
        {receiptConfig.thankYouMessage && (
          <div className="thermal-thank-you">{receiptConfig.thankYouMessage}</div>
        )}
        {receiptConfig.returnPolicy && (
          <div className="thermal-policy">{receiptConfig.returnPolicy}</div>
        )}
        {receiptConfig.developerCredit && (
          <div className="thermal-credit">{receiptConfig.developerCredit}</div>
        )}
      </footer>
    </article>
  )
}
