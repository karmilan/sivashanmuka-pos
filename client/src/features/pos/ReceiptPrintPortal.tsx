import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { ThermalReceipt, applyThermalPageWidth, type ThermalReceiptProps } from './ThermalReceipt'
import { receiptConfig } from './receipt-config'

/**
 * Portals the receipt directly under <body> so @media print can set
 * `#root { display: none !important }` and print only the receipt
 * with zero blank extra pages and zero modal clipping.
 */
export function ReceiptPrintPortal(props: ThermalReceiptProps) {
  const width = props.paperWidth ?? receiptConfig.defaultPaperWidth

  useEffect(() => {
    applyThermalPageWidth(width)
  }, [width])

  if (typeof document === 'undefined') return null

  return createPortal(
    <div className="thermal-print-root" aria-hidden="true">
      <ThermalReceipt {...props} paperWidth={width} />
    </div>,
    document.body,
  )
}
