import { apiClient } from '../hooks/useApi';
import { USE_MOCK, mockDb, uid, delay, findOrCreateLevel, applyMovementToMockLevels } from '../mocks/db';
import { ApiError } from '../utils/apiError';
import type { StockLevel, StockMovement } from '../types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function toWIBDate(isoString: string): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date(isoString));
}

// ─── Service ──────────────────────────────────────────────────────────────────

export interface StockMovementQuery {
  /** Single WIB day (YYYY-MM-DD); ignored when both range bounds are supplied. */
  date?: string;
  /** Inclusive WIB range bounds (YYYY-MM-DD) — both must be present to take effect. */
  startDate?: string;
  endDate?: string;
  /** Restricts the result to a single product. */
  productId?: string;
}

export const stockService = {
  getLevels: (locationId?: string): Promise<StockLevel[]> => {
    if (!USE_MOCK) {
      const params = locationId ? { locationId } : undefined;
      return apiClient.get<StockLevel[]>('/api/stock/levels', { params }).then((r) => r.data);
    }
    const levels = locationId
      ? mockDb.stockLevels.filter((l) => l.locationId === locationId)
      : [...mockDb.stockLevels];
    return delay(levels);
  },

  getMovements: (query?: StockMovementQuery): Promise<StockMovement[]> => {
    if (!USE_MOCK) {
      const params = new URLSearchParams();
      if (query?.date) params.set('date', query.date);
      if (query?.startDate) params.set('start_date', query.startDate);
      if (query?.endDate) params.set('end_date', query.endDate);
      if (query?.productId) params.set('product_id', query.productId);
      const qs = params.toString();
      return apiClient.get<StockMovement[]>(`/api/stock/movements${qs ? `?${qs}` : ''}`).then((r) => r.data);
    }

    const all = [...mockDb.stockMovements].reverse();
    const useRange = !!query?.startDate && !!query?.endDate;
    let filtered = all;
    if (useRange) {
      // Range wins over `date`, mirroring the API contract.
      filtered = all.filter((m) => {
        const day = toWIBDate(m.createdAt);
        return day >= query!.startDate! && day <= query!.endDate!;
      });
    } else if (query?.date) {
      filtered = all.filter((m) => toWIBDate(m.createdAt) === query.date);
    }
    if (query?.productId) filtered = filtered.filter((m) => m.productId === query.productId);
    return delay(filtered);
  },

  receive: (data: { productId: string; toLocationId: string; quantity: number; containerStatus?: string; purchaseCost?: number; note?: string }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/movements', { ...data, movementType: 'receive' }).then((r) => r.data);
    const prod = mockDb.products.find((p) => p.id === data.productId);
    const loc  = mockDb.locations.find((l) => l.id === data.toLocationId);
    mockDb.stockMovements.push({
      id: uid(), movementType: 'receive',
      productId: data.productId, productName: prod?.name ?? '',
      toLocationId: data.toLocationId, toLocationName: loc?.name,
      quantity: data.quantity, containerStatus: data.containerStatus as StockMovement['containerStatus'],
      purchaseCost: data.purchaseCost, note: data.note,
      createdByName: 'Demo User', createdAt: new Date().toISOString(),
    });
    const level = findOrCreateLevel(data.productId, data.toLocationId);
    if (prod?.category === 'refillable') {
      if (data.containerStatus === 'filled') level.quantityFilled = (level.quantityFilled ?? 0) + data.quantity;
      else level.quantityEmpty = (level.quantityEmpty ?? 0) + data.quantity;
    } else {
      level.quantityTotal = (level.quantityTotal ?? 0) + data.quantity;
    }
    return delay(undefined);
  },

  defect: (data: { productId: string; fromLocationId: string; quantity: number; containerStatus?: string; note?: string }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/movements', { ...data, movementType: 'defect' }).then((r) => r.data);
    const prod = mockDb.products.find((p) => p.id === data.productId);
    const loc  = mockDb.locations.find((l) => l.id === data.fromLocationId);
    mockDb.stockMovements.push({
      id: uid(), movementType: 'defect',
      productId: data.productId, productName: prod?.name ?? '',
      fromLocationId: data.fromLocationId, fromLocationName: loc?.name,
      quantity: data.quantity, containerStatus: data.containerStatus as StockMovement['containerStatus'],
      note: data.note, createdByName: 'Demo User', createdAt: new Date().toISOString(),
    });
    const level = findOrCreateLevel(data.productId, data.fromLocationId);
    if (prod?.category === 'refillable') {
      // filled defect → convert to empty (not a stock loss)
      level.quantityFilled = Math.max(0, (level.quantityFilled ?? 0) - data.quantity);
      level.quantityEmpty = (level.quantityEmpty ?? 0) + data.quantity;
    } else {
      level.quantityTotal = Math.max(0, (level.quantityTotal ?? 0) - data.quantity);
    }
    return delay(undefined);
  },

  transfer: (data: { productId: string; fromLocationId: string; toLocationId: string; quantity: number; containerStatus?: string; note?: string }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/transfer', data).then((r) => r.data);
    const prod    = mockDb.products.find((p) => p.id === data.productId);
    const fromLoc = mockDb.locations.find((l) => l.id === data.fromLocationId);
    const toLoc   = mockDb.locations.find((l) => l.id === data.toLocationId);
    mockDb.stockMovements.push({
      id: uid(), movementType: 'transfer',
      productId: data.productId, productName: prod?.name ?? '',
      fromLocationId: data.fromLocationId, fromLocationName: fromLoc?.name,
      toLocationId: data.toLocationId, toLocationName: toLoc?.name,
      quantity: data.quantity, containerStatus: data.containerStatus as StockMovement['containerStatus'],
      note: data.note, createdByName: 'Demo User', createdAt: new Date().toISOString(),
    });
    const fromLevel = findOrCreateLevel(data.productId, data.fromLocationId);
    const toLevel   = findOrCreateLevel(data.productId, data.toLocationId);
    if (prod?.category === 'refillable') {
      if (data.containerStatus === 'filled') {
        fromLevel.quantityFilled = Math.max(0, (fromLevel.quantityFilled ?? 0) - data.quantity);
        toLevel.quantityFilled   = (toLevel.quantityFilled ?? 0) + data.quantity;
      } else {
        fromLevel.quantityEmpty  = Math.max(0, (fromLevel.quantityEmpty ?? 0) - data.quantity);
        toLevel.quantityEmpty    = (toLevel.quantityEmpty ?? 0) + data.quantity;
      }
    } else {
      fromLevel.quantityTotal = Math.max(0, (fromLevel.quantityTotal ?? 0) - data.quantity);
      toLevel.quantityTotal   = (toLevel.quantityTotal ?? 0) + data.quantity;
    }
    return delay(undefined);
  },

  vendorExchange: (data: { productId: string; locationId: string; emptyQuantity: number; filledQuantity: number; purchaseCost: number; note?: string }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/vendor-exchange', data).then((r) => r.data);
    const prod  = mockDb.products.find((p) => p.id === data.productId);
    const loc   = mockDb.locations.find((l) => l.id === data.locationId);
    const level = findOrCreateLevel(data.productId, data.locationId);
    level.quantityEmpty  = Math.max(0, (level.quantityEmpty ?? 0) - data.emptyQuantity);
    level.quantityFilled = (level.quantityFilled ?? 0) + data.filledQuantity;
    mockDb.stockMovements.push({
      id: uid(), movementType: 'receive',
      productId: data.productId, productName: prod?.name ?? '',
      toLocationId: data.locationId, toLocationName: loc?.name,
      quantity: data.filledQuantity, containerStatus: 'filled',
      purchaseCost: data.purchaseCost, note: data.note ?? 'Tukar vendor',
      createdByName: 'Demo User', createdAt: new Date().toISOString(),
    });
    return delay(undefined);
  },

  /** Atomically converts empty containers → filled for selfproduced refillable products. */
  production: (data: { productId: string; locationId: string; quantity: number; productionCost?: number; note?: string }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/production', data).then((r) => r.data);
    const prod  = mockDb.products.find((p) => p.id === data.productId);
    const loc   = mockDb.locations.find((l) => l.id === data.locationId);
    const level = findOrCreateLevel(data.productId, data.locationId);
    level.quantityEmpty  = Math.max(0, (level.quantityEmpty ?? 0) - data.quantity);
    level.quantityFilled = (level.quantityFilled ?? 0) + data.quantity;
    const noteTxt = data.note
      ? `[Produksi] ${data.note}`
      : `[Produksi] Isi ${data.quantity} ${prod?.unit ?? ''} dari kontainer kosong`;
    mockDb.stockMovements.push({
      id: uid(), movementType: 'production',
      productId: data.productId, productName: prod?.name ?? '',
      fromLocationId: data.locationId, fromLocationName: loc?.name,
      toLocationId: data.locationId, toLocationName: loc?.name,
      quantity: data.quantity, containerStatus: 'filled',
      purchaseCost: data.productionCost, note: noteTxt,
      createdByName: 'Demo User', createdAt: new Date().toISOString(),
    });
    return delay(undefined);
  },

  /** Receive multiple products into the same destination in one operation.
   *  Real API: POST /api/stock/movements/bulk
   *  Mock: delegates to receive() for each item sequentially.
   */
  receiveBulk: (data: {
    toLocationId: string;
    note?: string;
    items: { productId: string; quantity: number; containerStatus?: string; purchaseCost?: number }[];
  }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/movements/bulk', { movementType: 'receive', toLocationId: data.toLocationId, note: data.note, items: data.items }).then(() => undefined);
    return data.items.reduce(
      (p, item) => p.then(() => stockService.receive({ ...item, toLocationId: data.toLocationId, note: data.note })),
      Promise.resolve() as Promise<void>,
    );
  },

  /** Transfer multiple products between the same pair of locations in one operation.
   *  Real API: POST /api/stock/transfer/bulk
   *  Mock: delegates to transfer() for each item sequentially.
   */
  transferBulk: (data: {
    fromLocationId: string;
    toLocationId: string;
    note?: string;
    items: { productId: string; quantity: number; containerStatus?: string }[];
  }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/transfer/bulk', data).then(() => undefined);
    return data.items.reduce(
      (p, item) => p.then(() => stockService.transfer({ ...item, fromLocationId: data.fromLocationId, toLocationId: data.toLocationId, note: data.note })),
      Promise.resolve() as Promise<void>,
    );
  },

  /** Exchange containers with vendor for multiple products in one operation.
   *  Real API: POST /api/stock/vendor-exchange/bulk
   *  Mock: delegates to vendorExchange() for each item sequentially.
   */
  vendorExchangeBulk: (data: {
    locationId: string;
    note?: string;
    items: { productId: string; emptyQuantity: number; filledQuantity: number; purchaseCost: number }[];
  }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/vendor-exchange/bulk', data).then(() => undefined);
    return data.items.reduce(
      (p, item) => p.then(() => stockService.vendorExchange({ ...item, locationId: data.locationId, note: data.note })),
      Promise.resolve() as Promise<void>,
    );
  },

  /**
   * Cancel/reverse a stock movement batch (FR-STK-017). Owner only. Linked container loans are reversed
   * with the batch, which is how a return without a sale is cancelled (FR-CON-008).
   */
  reverseMovement: (id: string): Promise<StockMovement[]> => {
    if (!USE_MOCK) return apiClient.post<StockMovement[]>(`/api/stock/movements/${id}/reverse`).then((r) => r.data);

    const fail = (message: string) => Promise.reject(new ApiError(message, 400));
    const movement = mockDb.stockMovements.find((m) => m.id === id);
    if (!movement) return fail('Pergerakan stok tidak ditemukan.');
    if (movement.movementType === 'dispatch') return fail('Pergerakan dispatch tidak dapat dibatalkan di sini. Batalkan transaksinya.');
    if (movement.transactionId) return fail('Pergerakan ini bagian dari transaksi. Batalkan transaksinya.');
    if (movement.isReversed || movement.isReversal) return fail('Pergerakan ini sudah pernah dibatalkan.');

    const batch = movement.batchId
      ? mockDb.stockMovements.filter((m) => m.batchId === movement.batchId && !m.isReversed && !m.isReversal)
      : [movement];
    const reversalBatchId = uid();
    const createdAt = new Date().toISOString();
    const created = batch.map((m) => {
      m.isReversed = true;
      applyMovementToMockLevels(m, -1);
      const reversal: StockMovement = {
        ...m,
        id: uid(),
        fromLocationId: m.toLocationId, fromLocationName: m.toLocationName,
        toLocationId: m.fromLocationId, toLocationName: m.fromLocationName,
        purchaseCost: undefined,
        note: `Koreksi: ${m.productName} (${m.quantity})`,
        batchId: reversalBatchId,
        isReversed: false,
        isReversal: true,
        // Like the API, a correction row is linked to neither the loan nor its customer.
        containerLoanId: null,
        customerId: undefined,
        customerName: undefined,
        createdByName: 'Demo User',
        createdAt,
      };
      mockDb.stockMovements.push(reversal);
      return reversal;
    });

    const loanIds = new Set(batch.map((m) => m.containerLoanId).filter((loanId): loanId is string => !!loanId));
    mockDb.containerLoans.forEach((loan) => { if (loanIds.has(loan.id)) loan.isReversed = true; });
    return delay(created);
  },

  /** Create a stock adjustment to reconcile physical vs system stock. Owner only. */
  adjust: (data: { locationId: string; productId: string; adjustmentQuantity: number; containerStatus?: string; note: string }): Promise<void> => {
    return apiClient.post('/api/stock/adjustment', data).then(() => undefined);
  },

  /** Bulk stock adjustment — multiple products in one operation. Owner only. */
  adjustBulk: (data: {
    locationId: string;
    note: string;
    items: { productId: string; adjustmentQuantity: number; containerStatus?: string }[];
  }): Promise<void> => {
    if (!USE_MOCK) return apiClient.post('/api/stock/adjustment/bulk', data).then(() => undefined);
    return data.items.reduce(
      (p, item) => p.then(() => stockService.adjust({ locationId: data.locationId, productId: item.productId, adjustmentQuantity: item.adjustmentQuantity, containerStatus: item.containerStatus, note: data.note })),
      Promise.resolve() as Promise<void>,
    );
  },
};

