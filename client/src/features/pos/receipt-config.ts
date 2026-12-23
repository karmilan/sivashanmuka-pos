export type ReceiptPaperWidth = '80mm' | '58mm'

export type ShopReceiptHeader = {
  address: string
  phone?: string
}

/**
 * Frontend-only receipt printing configuration.
 * Update paper width, phone numbers, and return policy text here.
 * None of these values modify backend records, prices, or sale totals.
 */
export const receiptConfig = {
  defaultPaperWidth: '80mm' as ReceiptPaperWidth,
  thankYouMessage: 'Thank you for shopping with us!',
  returnPolicy: '', // Optional: add your exact return policy text here when decided.
  developerCredit: 'Powered by Seyonx Labs',
  defaultHeader: {
    address: 'No 1, Thellipalai, Jaffna',
    phone: '',
  } satisfies ShopReceiptHeader,
}

const shopHeaders: Array<{ match: string; header: ShopReceiptHeader }> = [
  {
    match: 'multy',
    header: { address: 'No 1, Thellipalai, Jaffna', phone: '' },
  },
  {
    match: 'multi',
    header: { address: 'No 1, Thellipalai, Jaffna', phone: '' },
  },
  {
    match: 'smart',
    header: { address: 'No 1, Thellipalai, Jaffna', phone: '' },
  },
]

export function getShopReceiptHeader(shopName: string, shopCode?: string): ShopReceiptHeader {
  const haystack = `${shopName} ${shopCode ?? ''}`.toLowerCase()
  const matched = shopHeaders.find(({ match }) => haystack.includes(match))
  return matched?.header ?? receiptConfig.defaultHeader
}
