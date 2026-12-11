import { apiClient } from '../hooks/useApi';
import { USE_MOCK, mockDb, uid, delay, applyMovementToMockLevels } from '../mocks/db';
import { ApiError } from '../utils/apiError';
import { todayWIB } from '../utils/stockPeriod';
import type {
  ContainerLoan,
  ContainerReturn,
  CreateBulkContainerLoanRequest,
  CreateContainerReturnRequest,
  StockMovement,
} from '../types';

function toWIBDate(isoString: string): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date(isoString));
}

/**
 * Mock equivalent of `GET /api/container-returns` (FR-CON-008): the original movements of returns without
 * a sale — receive + empty, linked to a container loan and to no transaction — grouped per batch.
 */
function mockReturnsOn(date: string): ContainerReturn[] {
  const movements = mockDb.stockMovements.filter((m) =>
    m.movementType === 'receive' && m.containerStatus === 'empty'
    && !!m.containerLoanId && !m.transactionId && !m.isReversal
    && toWIBDate(m.createdAt) === date);

  const byBatch = new Map<string, StockMovement[]>();
  for (const m of movements) {
    const key = m.batchId ?? m.id;
    byBatch.set(key, [...(byBatch.get(key) ?? []), m]);
  }

  return [...byBatch.entries()]
    .map(([batchId, group]) => {
      const first = group[0];
      const loan = mockDb.containerLoans.find((l) => l.id === first.containerLoanId);
      return {
        batchId,
        customerId: loan?.customerId ?? first.customerId ?? '',
        customerName: loan?.customerName ?? first.customerName ?? '',
        locationId: first.toLocationId ?? '',
        locationName: first.toLocationName ?? '',
        staffId: mockDb.users.find((u) => u.name === first.createdByName)?.id ?? 'mock-user-id',
        staffName: first.createdByName,
        note: loan?.notes ?? null,
        isReversed: group.some((m) => m.isReversed),
        createdAt: first.createdAt,
        items: group
          .map((m) => ({
            movementId: m.id,
            containerLoanId: m.containerLoanId ?? '',
            productId: m.productId,
            productName: m.productName,
            productUnit: mockDb.products.find((p) => p.id === m.productId)?.unit ?? '',
            quantity: m.quantity,
          }))
          .sort((a, b) => a.productName.localeCompare(b.productName)),
      };
    })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export const containerLoanService = {
  list: (customerId?: string): Promise<ContainerLoan[]> => {
    if (!USE_MOCK) {
      const params = customerId ? { customerId } : undefined;
      return apiClient.get<ContainerLoan[]>('/api/container-loans', { params }).then((r) => r.data);
    }
    // The API leaves reversed loans out of the event log.
    const active = mockDb.containerLoans.filter((l) => !l.isReversed);
    return delay(customerId ? active.filter((l) => l.customerId === customerId) : [...active]);
  },

  create: (data: { customerId: string; productId: string; quantity: number; notes?: string }): Promise<ContainerLoan> => {
    if (!USE_MOCK) return apiClient.post<ContainerLoan>('/api/container-loans', data).then((r) => r.data);
    const customer = mockDb.customers.find((c) => c.id === data.customerId);
    const product = mockDb.products.find((p) => p.id === data.productId);
    const loan: ContainerLoan = {
      id: uid(), customerId: data.customerId, customerName: customer?.name ?? '',
      productId: data.productId, productName: product?.name ?? '',
      quantity: data.quantity, notes: data.notes,
      createdByName: 'Demo User', createdAt: new Date().toISOString(),
    };
    mockDb.containerLoans.push(loan);
    return delay({ ...loan });
  },

  createBulk: (data: CreateBulkContainerLoanRequest): Promise<ContainerLoan[]> => {
    if (!USE_MOCK) return apiClient.post<ContainerLoan[]>('/api/container-loans/bulk', data).then((r) => r.data);
    const customer = mockDb.customers.find((c) => c.id === data.customerId);
    const loans: ContainerLoan[] = data.items.map((item) => {
      const product = mockDb.products.find((p) => p.id === item.productId);
      const loan: ContainerLoan = {
        id: uid(), customerId: data.customerId, customerName: customer?.name ?? '',
        productId: item.productId, productName: product?.name ?? '',
        quantity: item.quantity, notes: item.note ?? data.note,
        createdByName: 'Demo User', createdAt: new Date().toISOString(),
      };
      mockDb.containerLoans.push(loan);
      return loan;
    });
    return delay([...loans]);
  },

  /**
   * FR-CON-008 — empty containers a customer hands back without a sale (`POST /api/container-returns`).
   * Per item one negative container loan plus one receive/empty movement linked to it, in one batch.
   */
  createReturn: (data: CreateContainerReturnRequest): Promise<ContainerReturn> => {
    if (!USE_MOCK) return apiClient.post<ContainerReturn>('/api/container-returns', data).then((r) => r.data);

    const fail = (message: string) => Promise.reject(new ApiError(message, 400));
    if (data.items.length === 0) return fail('Tambahkan minimal satu kontainer kosong.');
    if (data.items.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1)) return fail('Jumlah kontainer minimal 1.');
    if (new Set(data.items.map((i) => i.productId)).size !== data.items.length) return fail('Produk tidak boleh duplikat.');
    const note = data.note?.trim() || undefined;
    if (note && note.length > 255) return fail('Catatan tidak boleh lebih dari 255 karakter.');
    const customer = mockDb.customers.find((c) => c.id === data.customerId && c.isActive);
    if (!customer) return fail('Pelanggan tidak valid.');
    const location = mockDb.locations.find((l) => l.id === data.locationId && l.isActive);
    if (!location) return fail('Lokasi tidak valid.');
    const products = data.items.map((i) => mockDb.products.find((p) => p.id === i.productId));
    if (products.some((p) => !p || !p.isActive || p.category !== 'refillable')) {
      return fail('Kontainer kosong hanya berlaku untuk produk refillable yang aktif.');
    }

    const batchId = uid();
    const createdAt = new Date().toISOString();
    data.items.forEach((item, index) => {
      const product = products[index]!;
      const loanId = uid();
      mockDb.containerLoans.push({
        id: loanId, customerId: customer.id, customerName: customer.name,
        productId: product.id, productName: product.name,
        quantity: -item.quantity, notes: note,
        createdByName: 'Demo User', createdAt,
      });
      const movement: StockMovement = {
        id: uid(), movementType: 'receive',
        productId: product.id, productName: product.name,
        toLocationId: location.id, toLocationName: location.name,
        quantity: item.quantity, containerStatus: 'empty',
        note: note ?? 'Pengembalian/Peminjaman kontainer kosong',
        createdByName: 'Demo User', createdAt,
        customerId: customer.id, customerName: customer.name,
        containerLoanId: loanId, batchId,
      };
      mockDb.stockMovements.push(movement);
      applyMovementToMockLevels(movement, 1);
    });

    return delay(mockReturnsOn(toWIBDate(createdAt)).find((r) => r.batchId === batchId)!);
  },

  /**
   * FR-CON-008 — returns without a sale recorded on a WIB day (default today). Kurir/kasir only get their
   * own from the API; the mock returns every one, like `transactionService.list()`.
   */
  listReturns: (date?: string): Promise<ContainerReturn[]> => {
    if (!USE_MOCK) {
      return apiClient
        .get<ContainerReturn[]>(`/api/container-returns${date ? `?date=${date}` : ''}`)
        .then((r) => r.data);
    }
    return delay(mockReturnsOn(date ?? todayWIB()));
  },
};
