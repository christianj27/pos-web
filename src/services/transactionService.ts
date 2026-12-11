import { apiClient } from '../hooks/useApi';
import { USE_MOCK, mockDb, uid, delay } from '../mocks/db';
import { ApiError } from '../utils/apiError';
import type { Transaction } from '../types';

export interface CreateTransactionPayload {
  transactionType: string;
  customerId?: string;
  locationId?: string;
  items: { productId: string; quantity: number; unitPrice: number }[];
  paidAmount: number;
  paymentMethod?: 'cash' | 'transfer' | 'qris';
  notes?: string;
  containerReturns?: { productId: string; quantity: number }[];
  debtPaymentAmount?: number;
}

/** FR-STL-008 — correct a transaction while its business date is still open. */
export interface UpdateTransactionPayload {
  items: { productId: string; quantity: number; unitPrice: number }[];
  paidAmount: number;
  paymentMethod?: 'cash' | 'transfer' | 'qris';
  referenceNo?: string;
  notes?: string;
  reason: string;
}

function toWIBDate(isoString: string): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date(isoString));
}

export const transactionService = {
  list: (date?: string): Promise<Transaction[]> => {
    if (!USE_MOCK) return apiClient.get<Transaction[]>(`/api/transactions${date ? `?date=${date}` : ''}`).then((r) => r.data);
    const all = [...mockDb.transactions].reverse();
    const filtered = date ? all.filter((tx) => toWIBDate(tx.createdAt) === date) : all;
    return delay(filtered);
  },

  get: (id: string): Promise<Transaction> => {
    if (!USE_MOCK) return apiClient.get<Transaction>(`/api/transactions/${id}`).then((r) => r.data);
    const tx = mockDb.transactions.find((t) => t.id === id)!;
    return delay({ ...tx, containerReturns: tx.containerReturns ?? [] });
  },

  create: (data: CreateTransactionPayload): Promise<Transaction> => {
    if (!USE_MOCK) return apiClient.post<Transaction>('/api/transactions', data).then((r) => r.data);
    const customer = data.customerId ? mockDb.customers.find((c) => c.id === data.customerId) : undefined;
    const location = data.locationId ? mockDb.locations.find((l) => l.id === data.locationId) : undefined;
    const items = data.items.map((i) => {
      const prod = mockDb.products.find((p) => p.id === i.productId);
      return { productId: i.productId, productName: prod?.name ?? '', quantity: i.quantity, unitPrice: i.unitPrice, subtotal: i.quantity * i.unitPrice };
    });
    const totalAmount = items.reduce((s, i) => s + i.subtotal, 0);
    const tx: Transaction = {
      id: uid(), transactionType: data.transactionType as Transaction['transactionType'],
      customerId: customer?.id, customerName: customer?.name,
      staffId: 'mock-user-id', staffName: 'Demo User',
      locationId: location?.id, locationName: location?.name,
      items, totalAmount, paidAmount: data.paidAmount,
      paymentMethod: data.paymentMethod ?? 'cash',
      notes: data.notes,
      status: 'completed',
      createdAt: new Date().toISOString(),
    };
    mockDb.transactions.push(tx);
    // Update customer debt if underpaid
    const debt = totalAmount - data.paidAmount;
    if (customer && debt > 0) {
      customer.outstandingDebt = (customer.outstandingDebt ?? 0) + debt;
    }
    // Record ContainerLoans for refillable items (positive = lent) + dispatch StockMovements
    if (customer) {
      data.items.forEach((item) => {
        const prod = mockDb.products.find((p) => p.id === item.productId);
        if (prod?.category === 'refillable') {
          mockDb.containerLoans.push({
            id: uid(), customerId: customer.id, customerName: customer.name ?? '',
            productId: item.productId, productName: prod.name,
            quantity: item.quantity, transactionId: tx.id,
            createdByName: 'Demo User', createdAt: new Date().toISOString(),
          });
          // Dispatch movement: filled stock leaving the source location
          mockDb.stockMovements.push({
            id: uid(),
            movementType: 'dispatch',
            productId: item.productId, productName: prod.name,
            fromLocationId: tx.locationId ?? '',
            fromLocationName: tx.locationName ?? '',
            quantity: item.quantity,
            containerStatus: 'filled',
            note: `Penjualan ${tx.id} — ${customer.name}`,
            createdByName: 'Demo User', createdAt: new Date().toISOString(),
            transactionId: tx.id, customerId: customer.id, customerName: customer.name,
          });
        }
      });
    }
    // Empty containers received (FR-CON-002) — any refillable product. The empty stock is always recorded;
    // the customer's (negative) loan only when there is a customer to track it against (FR-TXN-012).
    const returns = (data.containerReturns ?? []).filter((ret) => ret.quantity > 0);
    returns.forEach((ret) => {
      const retProd = mockDb.products.find((p) => p.id === ret.productId);
      if (customer) {
        mockDb.containerLoans.push({
          id: uid(), customerId: customer.id, customerName: customer.name ?? '',
          productId: ret.productId, productName: retProd?.name ?? '',
          quantity: -ret.quantity, transactionId: tx.id,
          createdByName: 'Demo User', createdAt: new Date().toISOString(),
        });
      }
      mockDb.stockMovements.push({
        id: uid(),
        movementType: 'receive',
        productId: ret.productId, productName: retProd?.name ?? '',
        toLocationId: tx.locationId ?? '',
        toLocationName: tx.locationName ?? '',
        quantity: ret.quantity,
        containerStatus: 'empty',
        note: customer ? `Kontainer kosong diterima dari ${customer.name} (${tx.id})` : `Kontainer kosong diterima (${tx.id})`,
        createdByName: 'Demo User', createdAt: new Date().toISOString(),
        transactionId: tx.id, customerId: customer?.id, customerName: customer?.name,
      });
    });
    // Mock-only: the detail endpoint derives these from the return movements (FR-TXN-008).
    tx.containerReturns = returns.map((ret) => ({
      productId: ret.productId,
      productName: mockDb.products.find((p) => p.id === ret.productId)?.name ?? '',
      quantity: ret.quantity,
    }));
    // Record old debt payment if provided
    if (customer && data.debtPaymentAmount && data.debtPaymentAmount > 0) {
      mockDb.debtPayments.push({
        id: uid(), customerId: customer.id, customerName: customer.name ?? '',
        amount: data.debtPaymentAmount, method: 'cash', transactionId: tx.id,
        createdByName: 'Demo User', createdAt: new Date().toISOString(),
      });
      customer.outstandingDebt = Math.max(0, (customer.outstandingDebt ?? 0) - data.debtPaymentAmount);
    }
    return delay({ ...tx });
  },

  /**
   * FR-STL-008 — corrects an open-day transaction (items, amounts, method, notes) with a reason.
   * The mock restates the transaction row only; the real backend also rewrites the dispatch stock
   * movements and container loans and writes an audit entry.
   */
  update: (id: string, data: UpdateTransactionPayload): Promise<Transaction> => {
    if (!USE_MOCK) return apiClient.put<Transaction>(`/api/transactions/${id}`, data).then((r) => r.data);

    const tx = mockDb.transactions.find((t) => t.id === id);
    if (!tx) throw new ApiError('Transaksi tidak ditemukan.', 404);
    if (tx.status === 'cancelled') throw new ApiError('Transaksi sudah dibatalkan.', 400);

    const items = data.items.map((i) => {
      const prod = mockDb.products.find((p) => p.id === i.productId);
      return {
        productId: i.productId,
        productName: prod?.name ?? '',
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        subtotal: i.quantity * i.unitPrice,
      };
    });
    const totalAmount = items.reduce((s, i) => s + i.subtotal, 0);

    if (data.paidAmount > totalAmount)
      throw new ApiError('Jumlah bayar tidak boleh melebihi total transaksi.', 400);

    tx.items = items;
    tx.totalAmount = totalAmount;
    tx.paidAmount = data.paidAmount;
    tx.paymentMethod = data.paymentMethod ?? tx.paymentMethod;
    tx.notes = data.notes;

    return delay({ ...tx });
  },

  updateStatus: (id: string, status: string): Promise<void> => {
    if (!USE_MOCK) return apiClient.put(`/api/transactions/${id}/status`, { status }).then((r) => r.data);
    const tx = mockDb.transactions.find((t) => t.id === id);
    if (tx && status === 'cancelled') {
      tx.status = 'cancelled';
      // Send the empty containers received back out, from the movements themselves so anonymous returns
      // (no loan) are covered too; one already reversed is skipped (FR-TXN-009).
      const txMovements = mockDb.stockMovements.filter((m) => m.transactionId === id && !m.isReversal);
      txMovements
        .filter((m) => m.movementType === 'receive' && m.containerStatus === 'empty' && !m.isReversed)
        .forEach((m) => {
          mockDb.stockMovements.push({
            ...m,
            id: uid(),
            movementType: 'dispatch',
            fromLocationId: m.toLocationId, fromLocationName: m.toLocationName,
            toLocationId: undefined, toLocationName: undefined,
            note: `Pembatalan transaksi #${tx.id}`,
            isReversal: true,
            createdByName: 'System',
            createdAt: new Date().toISOString(),
          });
        });
      txMovements.forEach((m) => { m.isReversed = true; });
      // Auto-reverse stock: add compensating StockMovements (receive back to source)
      tx.items.forEach((item) => {
        mockDb.stockMovements.push({
          id: uid(),
          productId: item.productId,
          productName: item.productName,
          toLocationId: tx.locationId ?? '',
          toLocationName: tx.locationName ?? '',
          movementType: 'receive',
          quantity: item.quantity,
          note: `Pembatalan transaksi #${tx.id}`,
          createdByName: 'System',
          createdAt: new Date().toISOString(),
          transactionId: tx.id,
          isReversal: true,
        });
      });
      // Reverse ContainerLoans created for this transaction
      const loansForTx = mockDb.containerLoans.filter((l) => l.transactionId === id);
      loansForTx.forEach((loan) => {
        mockDb.containerLoans.push({
          id: uid(),
          customerId: loan.customerId,
          customerName: loan.customerName,
          productId: loan.productId,
          productName: loan.productName,
          quantity: -loan.quantity,
          transactionId: tx.id,
          notes: `Pembatalan transaksi #${tx.id}`,
          createdByName: 'System',
          createdAt: new Date().toISOString(),
        });
      });
      // Restore customer debt if paidAmount < totalAmount
      const debt = tx.totalAmount - tx.paidAmount;
      if (tx.customerId && debt > 0) {
        const c = mockDb.customers.find((c) => c.id === tx.customerId);
        if (c) c.outstandingDebt = Math.max(0, (c.outstandingDebt ?? 0) - debt);
      }
    }
    return delay(undefined);
  },

  addPayment: (id: string, amount: number): Promise<void> => {
    if (!USE_MOCK) return apiClient.post(`/api/transactions/${id}/payments`, { amount }).then((r) => r.data);
    const tx = mockDb.transactions.find((t) => t.id === id);
    if (tx) {
      tx.paidAmount = Math.min(tx.totalAmount, tx.paidAmount + amount);
      if (tx.paidAmount >= tx.totalAmount) tx.status = 'completed';
      // Reduce customer debt
      if (tx.customerId) {
        const c = mockDb.customers.find((c) => c.id === tx.customerId);
        if (c) c.outstandingDebt = Math.max(0, (c.outstandingDebt ?? 0) - amount);
      }
    }
    return delay(undefined);
  },
};
