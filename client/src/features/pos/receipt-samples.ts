import type { CheckoutResult } from './checkout'

export type ReceiptSampleKey = 'single' | 'thirty' | 'long'

/**
 * Test-only preview fixtures for calibrating 80mm / 58mm thermal printers.
 * Never persisted, never submitted to the API, and always labelled TEST PREVIEW.
 */
export function buildSampleReceipt(key: ReceiptSampleKey, shopId: string): CheckoutResult {
  const createdAt = '2026-12-23T09:35:00.000Z'

  if (key === 'single') {
    return {
      sale: {
        id: 'preview-single',
        shopId,
        status: 'COMPLETED',
        receiptNumber: 1001,
        subtotal: '450.00',
        total: '450.00',
        createdAt,
        payment: {
          method: 'CASH',
          paidAmount: '450.00',
          cashReceived: '1000.00',
          changeGiven: '550.00',
          reference: null,
        },
      },
      receipt: {
        saleId: 'preview-single',
        shopId,
        receiptNumber: 1001,
        subtotal: '450.00',
        total: '450.00',
        items: [
          {
            productName: 'Anchor Full Cream Milk Powder 400g',
            sku: 'MILK-400',
            baseUnit: 'PACKET',
            quantity: '1',
            unitPrice: '450.00',
            lineTotal: '450.00',
          },
        ],
      },
    }
  }

  if (key === 'long') {
    return {
      sale: {
        id: 'preview-long',
        shopId,
        status: 'COMPLETED',
        receiptNumber: 1003,
        subtotal: '4175.00',
        total: '4175.00',
        createdAt,
        payment: {
          method: 'CARD',
          paidAmount: '4175.00',
          cashReceived: null,
          changeGiven: null,
          reference: 'CARD-REF-884210',
        },
      },
      receipt: {
        saleId: 'preview-long',
        shopId,
        receiptNumber: 1003,
        subtotal: '4175.00',
        total: '4175.00',
        items: [
          {
            productName: 'Premium Extra Long Grain Red Raw Samba Rice Family Value Pack (Special Grade) 5kg',
            sku: 'RICE-RED-5KG',
            baseUnit: 'PACKET',
            quantity: '1',
            unitPrice: '1450.00',
            lineTotal: '1450.00',
          },
          {
            productName: 'சிவசண்முகம் சிறப்பு மல்லிகை அரிசி (Sivashanmuka Special Jasmine Rice) 2kg',
            baseUnit: 'KILOGRAM',
            quantity: '2.25',
            unitPrice: '320.00',
            lineTotal: '720.00',
          },
          {
            productName: 'සිවෂන්මුක විශේෂ ලංකා තේ කොළ පැකට්ටුව (Ceylon Tea Leaf Family Pack) 500g',
            baseUnit: 'PACKET',
            quantity: '2',
            unitPrice: '1002.50',
            lineTotal: '2005.00',
          },
        ],
      },
    }
  }

  const catalog: Array<[string, 'PIECE' | 'PACKET' | 'KILOGRAM' | 'LITRE', string, string, string]> = [
    ['White Sugar', 'KILOGRAM', '1', '260.00', '260.00'],
    ['Red Dhal (Mysore)', 'KILOGRAM', '0.5', '340.00', '170.00'],
    ['Coconut Oil 1L', 'LITRE', '1', '680.00', '680.00'],
    ['Wheat Flour', 'KILOGRAM', '1', '210.00', '210.00'],
    ['Table Salt 400g', 'PACKET', '1', '90.00', '90.00'],
    ['Sunlight Soap Bar', 'PIECE', '2', '165.00', '330.00'],
    ['Signal Toothpaste 120g', 'PIECE', '1', '280.00', '280.00'],
    ['Ceylon Black Tea 200g', 'PACKET', '1', '420.00', '420.00'],
    ['Munchee Cream Cracker', 'PACKET', '1', '240.00', '240.00'],
    ['Maggi Noodles Pack', 'PACKET', '3', '140.00', '420.00'],
  ]
  const items = Array.from({ length: 30 }, (_, index) => {
    const [name, baseUnit, quantity, unitPrice, lineTotal] = catalog[index % catalog.length]
    return {
      productName: `${String(index + 1).padStart(2, '0')}. ${name}`,
      baseUnit,
      quantity,
      unitPrice,
      lineTotal,
    }
  })
  // Saved total matches 3x sum of the 10-item catalog: 3 * 3100.00 = 9300.00
  return {
    sale: {
      id: 'preview-thirty',
      shopId,
      status: 'COMPLETED',
      receiptNumber: 1002,
      subtotal: '9300.00',
      total: '9300.00',
      createdAt,
      payment: {
        method: 'CASH',
        paidAmount: '9300.00',
        cashReceived: '10000.00',
        changeGiven: '700.00',
        reference: null,
      },
    },
    receipt: {
      saleId: 'preview-thirty',
      shopId,
      receiptNumber: 1002,
      subtotal: '9300.00',
      total: '9300.00',
      items,
    },
  }
}
