import { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { transactionService } from '../../services/transactionService';
import { settlementService } from '../../services/settlementService';
import { productService } from '../../services/productService';
import { customerService } from '../../services/customerService';
import { locationService } from '../../services/locationService';
import { userService } from '../../services/userService';
import { assignmentService } from '../../services/assignmentService';
import { stockService } from '../../services/stockService';
import { containerLoanService } from '../../services/containerLoanService';
import { useToast } from '../../context/ToastContext';
import { Button, Badge, Modal, Input, Select, EmptyState, Spinner, ConfirmDialog } from '../../components/common';
import { TRANSACTION_TYPE_LABELS, TRANSACTION_STATUS_LABELS, ASSIGNMENT_STATUS_LABELS } from '../../utils/constants';
import { formatCurrency, formatDate } from '../../utils/formatCurrency';
import { useAuth } from '../../hooks/useAuth';
import { getErrorMessage } from '../../utils/apiError';
import type {
  Transaction, Product, Customer, Location, User, DeliveryAssignment, StockLevel, CustomerPricingItem,
  ContainerReturn, ContainerReturnDetail, CustomerContainerBalanceItem,
} from '../../types';
import type { SettlementStatusInfo } from '../../types';
import { EditTransactionModal } from './EditTransactionModal';
import styles from './TransactionsPage.module.scss';

type PaymentMethod = 'cash' | 'transfer' | 'qris';
interface CartItem { productId: string; productName: string; quantity: number; unitPrice: number; }

/** One row of the list: a transaction, or a return of empty containers without a sale (FR-CON-008). */
type ListEntry =
  | { kind: 'transaction'; id: string; createdAt: string; tx: Transaction }
  | { kind: 'return'; id: string; createdAt: string; ret: ContainerReturn };

/** FR-CON-009 — a customer's net container balance in words. */
function describeContainerBalance(net: number, unit: string): string {
  if (net > 0) return `Pelanggan memegang ${net} ${unit}`;
  if (net < 0) return `${-net} ${unit} milik pelanggan ada di kami`;
  return 'Saldo kontainer 0';
}

function getTodayWIB(): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date());
}

const STATUS_TABS = [
  { value: 'all', label: 'Semua' },
  { value: 'completed', label: 'Selesai' },
  { value: 'cancelled', label: 'Dibatalkan' },
  { value: 'penugasan', label: 'Penugasan' },
] as const;

const PAYMENT_LABELS: Record<PaymentMethod, string> = {
  cash: 'Tunai',
  transfer: 'Transfer',
  qris: 'QRIS',
};

export function TransactionsPage() {
  const { user } = useAuth();
  const role = user?.role ?? '';
  const isOwner = role === 'owner';
  const isKurir = role === 'kurir';
  const isKasir = role === 'kasir';
  const { showToast } = useToast();

  // ── List state ───────────────────────────────────────────────────────────────
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [loading, setLoading] = useState(true);

  const [statusFilter, setStatusFilter] = useState<string>(() => (isKurir ? 'penugasan' : 'all'));
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [selectedDate, setSelectedDate] = useState<string>(getTodayWIB());

  const [assignments, setAssignments] = useState<DeliveryAssignment[]>([]);
  const [kurirUsers, setKurirUsers] = useState<User[]>([]);

  const [detailTx, setDetailTx] = useState<Transaction | null>(null);
  // Empty containers received, loaded from GET /api/transactions/{id} once the detail modal opens (FR-TXN-008)
  const [detailReturns, setDetailReturns] = useState<{ txId: string; items: ContainerReturnDetail[] } | null>(null);
  const [paymentTx, setPaymentTx] = useState<Transaction | null>(null);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [cancelTx, setCancelTx] = useState<Transaction | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [saving, setSaving] = useState(false);

  // ── Assignment cancel state ──────────────────────────────────────────────────
  const [cancelAssignment, setCancelAssignment] = useState<DeliveryAssignment | null>(null);
  const [cancellingAssignment, setCancellingAssignment] = useState(false);

  // ── Returns without a sale (FR-CON-008) — merged into the list; owner-only cancel ──
  const [containerReturnList, setContainerReturnList] = useState<ContainerReturn[]>([]);
  const [cancelReturn, setCancelReturn] = useState<ContainerReturn | null>(null);
  const [cancellingReturn, setCancellingReturn] = useState(false);

  // ── Fulfillment mode ─────────────────────────────────────────────────────────
  const [fulfillAssignment, setFulfillAssignment] = useState<DeliveryAssignment | null>(null);

  // ── Assignment creation overlay ──────────────────────────────────────────────
  const [assignmentOverlayOpen, setAssignmentOverlayOpen] = useState(false);
  const [assignStep, setAssignStep] = useState<1 | 2>(1);
  const [assignKurir, setAssignKurir] = useState<User | null>(null);
  const [assignCustomer, setAssignCustomer] = useState<Customer | null>(null);
  const [assignKurirSearch, setAssignKurirSearch] = useState('');
  const [assignCustomerSearch, setAssignCustomerSearch] = useState('');
  const [assignCart, setAssignCart] = useState<CartItem[]>([]);
  const [assignProductSearch, setAssignProductSearch] = useState('');
  const [assignNotes, setAssignNotes] = useState('');
  const [assignSaving, setAssignSaving] = useState(false);
  const [assignLocationId, setAssignLocationId] = useState('');

  // ── Overlay (3-step) state ───────────────────────────────────────────────────
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [step, setStep] = useState<1 | 2 | 3>(1);

  const defaultType = isKurir ? 'delivery' : 'counter';
  const [txType, setTxType] = useState(defaultType);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [customerSearch, setCustomerSearch] = useState('');
  const [locationId, setLocationId] = useState('');
  const [cart, setCart] = useState<CartItem[]>([]);
  const [productSearch, setProductSearch] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
  const [paidAmount, setPaidAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [skipCustomer, setSkipCustomer] = useState(false);
  const [debtPaymentAmount, setDebtPaymentAmount] = useState('');

  // ── Empty containers received (FR-CON-002 / FR-CON-008 / FR-CON-009) ────────
  const [step2Tab, setStep2Tab] = useState<'products' | 'containers'>('products');
  // Manual quantities per product. A refillable product without one follows its cart quantity
  // (one empty per filled container — the usual exchange) until the user edits that row.
  const [containerOverrides, setContainerOverrides] = useState<Record<string, number>>({});
  const [containerSearch, setContainerSearch] = useState('');
  const [containerBalances, setContainerBalances] = useState<CustomerContainerBalanceItem[]>([]);

  // ── Stock levels (for negative-stock warning) ────────────────────────────────
  const [stockLevels, setStockLevels] = useState<StockLevel[]>([]);
  const [txWarnings, setTxWarnings] = useState<string[]>([]);
  const [txConfirmOpen, setTxConfirmOpen] = useState(false);

  // ── Daily settlement gate (FR-STL) ───────────────────────────────────────────
  const [settlementBlock, setSettlementBlock] = useState<SettlementStatusInfo | null>(null);
  const [editTx, setEditTx] = useState<Transaction | null>(null);
  const navigate = useNavigate();

  // ── Customer pricing overrides ───────────────────────────────────────────────
  const [customerPricing, setCustomerPricing] = useState<CustomerPricingItem[]>([]);
  const [assignCustomerPricing, setAssignCustomerPricing] = useState<CustomerPricingItem[]>([]);

  function effectivePrice(productId: string, pricing: CustomerPricingItem[]): number {
    const item = pricing.find((p) => p.productId === productId);
    if (item?.customPrice != null) return item.customPrice;
    return products.find((p) => p.id === productId)?.basePrice ?? 0;
  }

  async function fetchCustomerPricing(customerId: string): Promise<CustomerPricingItem[]> {
    try {
      const raw = await customerService.getPricing(customerId);
      return Array.isArray(raw) ? raw : ((raw as { items?: CustomerPricingItem[] }).items ?? []);
    } catch {
      return [];
    }
  }

  /** FR-CON-009 — the customer's net container balance per product (empty list when unavailable). */
  async function fetchContainerBalances(customerId: string): Promise<CustomerContainerBalanceItem[]> {
    try {
      return (await customerService.getContainerLoans(customerId)).items;
    } catch {
      return [];
    }
  }

  const load = useCallback(async () => {
    const [txs, prods, custs, locs, asgns, usrs, lvls, stl, rets] = await Promise.all([
      transactionService.list(selectedDate).catch((err) => { showToast(getErrorMessage(err, 'Gagal memuat transaksi.'), 'error'); return []; }),
      productService.list().catch((err) => { showToast(getErrorMessage(err, 'Gagal memuat produk.'), 'error'); return []; }),
      customerService.list(role).catch((err) => { showToast(getErrorMessage(err, 'Gagal memuat pelanggan.'), 'error'); return []; }),
      locationService.list().catch((err) => { showToast(getErrorMessage(err, 'Gagal memuat lokasi.'), 'error'); return []; }),
      assignmentService.list(role, user?.id, selectedDate).catch((err) => { showToast(getErrorMessage(err, 'Gagal memuat penugasan.'), 'error'); return []; }),
      (isOwner || isKasir)
        ? userService.list().catch((err) => { showToast(getErrorMessage(err, 'Gagal memuat pengguna.'), 'error'); return []; })
        : Promise.resolve([]),
      stockService.getLevels().catch(() => []),
      settlementService.status(user?.id).catch(() => ({ blocked: false })),
      containerLoanService.listReturns(selectedDate).catch((err) => { showToast(getErrorMessage(err, 'Gagal memuat pengembalian kontainer.'), 'error'); return []; }),
    ]);
    setTransactions(txs as Transaction[]);
    setContainerReturnList(rets as ContainerReturn[]);
    setProducts((prods as Product[]).filter((p) => p.isActive));
    setCustomers((custs as Customer[]).filter((c) => c.isActive));
    setLocations((locs as Location[]).filter((l) => l.isActive));
    setAssignments(asgns as DeliveryAssignment[]);
    setKurirUsers((usrs as User[]).filter((u) => u.role === 'kurir' && u.isActive));
    setStockLevels(lvls as StockLevel[]);
    setSettlementBlock(stl as SettlementStatusInfo);
    setLoading(false);
  }, [selectedDate, role, user?.id, showToast, isOwner, isKasir]);

  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  // ── Filtered list ────────────────────────────────────────────────────────────
  const filteredTxs = useMemo(() => {
    return transactions.filter((tx) => {
      if (statusFilter !== 'all' && tx.status !== statusFilter) return false;
      if (isOwner && typeFilter !== 'all' && tx.transactionType !== typeFilter) return false;
      return true;
    });
  }, [transactions, statusFilter, typeFilter, isOwner]);

  // Returns without a sale (FR-CON-008) join the list by status. They have no transaction type, so the
  // owner's type filter hides them unless it is "Semua Tipe".
  const listEntries = useMemo<ListEntry[]>(() => {
    const txEntries: ListEntry[] = filteredTxs.map((tx) => ({ kind: 'transaction', id: tx.id, createdAt: tx.createdAt, tx }));
    const showReturns = !(isOwner && typeFilter !== 'all');
    const returnEntries: ListEntry[] = showReturns
      ? containerReturnList
          .filter((r) => statusFilter === 'all' || (statusFilter === 'cancelled' ? r.isReversed : !r.isReversed))
          .map((r) => ({ kind: 'return', id: r.batchId, createdAt: r.createdAt, ret: r }))
      : [];
    return [...txEntries, ...returnEntries]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }, [filteredTxs, containerReturnList, statusFilter, typeFilter, isOwner]);

  // ── Overlay helpers ──────────────────────────────────────────────────────────
  function openOverlay() {
    setStep(1);
    setSelectedCustomer(null); setCustomerSearch('');
    setCart([]); setProductSearch('');
    setTxType(defaultType); setLocationId('');
    setPaymentMethod('cash'); setPaidAmount(''); setNotes('');
    setSkipCustomer(false); setDebtPaymentAmount('');
    setStep2Tab('products'); setContainerOverrides({}); setContainerSearch(''); setContainerBalances([]);
    setCustomerPricing([]);
    // Auto-fill location for locked roles
    if (isKasir) {
      const wh = locations.find((l) => l.type === 'warehouse' && l.isActive);
      if (wh) setLocationId(wh.id);
    } else if (isKurir) {
      const truck = locations.find((l) => l.type === 'vehicle' && l.assignedTo === user?.id && l.isActive);
      if (truck) setLocationId(truck.id);
    }
    setOverlayOpen(true);
  }

  function closeOverlay() { setOverlayOpen(false); setFulfillAssignment(null); }

  function goBack() {
    if (step === 2) setStep(1);
    else if (step === 3) setStep(2);
    else closeOverlay();
  }

  async function advanceToStep2() {
    if (selectedCustomer) {
      const [pricing, balances] = await Promise.all([
        fetchCustomerPricing(selectedCustomer.id),
        fetchContainerBalances(selectedCustomer.id),
      ]);
      setCustomerPricing(pricing);
      setContainerBalances(balances);
    }
    // Picking a customer after an earlier "Lewati" makes the sale non-anonymous again.
    setSkipCustomer(false);
    setStep(2);
  }

  function handleSkipCustomer() {
    setSelectedCustomer(null);
    setSkipCustomer(true);
    setCustomerPricing([]);
    setContainerBalances([]);
    setStep(2);
  }

  // ── Cart helpers ─────────────────────────────────────────────────────────────
  function incrementQty(prod: Product) {
    setCart((prev) => {
      const existing = prev.find((c) => c.productId === prod.id);
      if (existing) {
        return prev.map((c) => c.productId === prod.id ? { ...c, quantity: c.quantity + 1 } : c);
      }
      return [...prev, { productId: prod.id, productName: prod.name, quantity: 1, unitPrice: effectivePrice(prod.id, customerPricing) }];
    });
  }

  function decrementQty(productId: string) {
    setCart((prev) => {
      const existing = prev.find((c) => c.productId === productId);
      if (!existing) return prev;
      if (existing.quantity <= 1) return prev.filter((c) => c.productId !== productId);
      return prev.map((c) => c.productId === productId ? { ...c, quantity: c.quantity - 1 } : c);
    });
  }

  function setQtyDirect(prod: Product, val: number) {
    if (val <= 0) {
      setCart((prev) => prev.filter((c) => c.productId !== prod.id));
    } else {
      setCart((prev) => {
        const existing = prev.find((c) => c.productId === prod.id);
        if (existing) {
          return prev.map((c) => c.productId === prod.id ? { ...c, quantity: val } : c);
        }
        return [...prev, { productId: prod.id, productName: prod.name, quantity: val, unitPrice: effectivePrice(prod.id, customerPricing) }];
      });
    }
  }

  function cartQty(productId: string): number {
    return cart.find((c) => c.productId === productId)?.quantity ?? 0;
  }

  const total = cart.reduce((s, c) => s + c.quantity * c.unitPrice, 0);
  const paid = parseFloat(paidAmount) || 0;
  const debt = Math.max(0, total - paid);

  // ── Empty containers received (FR-CON-002 / FR-CON-008 / FR-CON-009) ────────
  const refillableProducts = products.filter((p) => p.category === 'refillable');
  // With a customer the return is tracked against them; an anonymous sale only adds empty stock (FR-TXN-012).
  const canRecordContainers = !!selectedCustomer || skipCustomer;
  const showContainerTab = canRecordContainers && refillableProducts.length > 0;

  function returnQty(productId: string): number {
    return containerOverrides[productId] ?? cartQty(productId);
  }

  function setReturnQty(productId: string, qty: number) {
    setContainerOverrides((prev) => ({ ...prev, [productId]: Math.max(0, qty) }));
  }

  function containerBalance(productId: string): number {
    return containerBalances.find((b) => b.productId === productId)?.netQuantity ?? 0;
  }

  /** The customer's net after this visit: filled containers sold are lent, empties received are returned. */
  function containerBalanceAfter(productId: string): number {
    return containerBalance(productId) + cartQty(productId) - returnQty(productId);
  }

  /** FR-CON-009 — empties beyond what the customer holds; they become the customer's containers with us. */
  function overReturnQty(productId: string): number {
    if (!selectedCustomer) return 0;
    const after = containerBalanceAfter(productId);
    return after < 0 ? Math.min(returnQty(productId), -after) : 0;
  }

  const containerItems = canRecordContainers
    ? refillableProducts
        .map((p) => ({ productId: p.id, productName: p.name, unit: p.unit, quantity: returnQty(p.id) }))
        .filter((i) => i.quantity > 0)
    : [];
  const totalReturnQty = containerItems.reduce((s, i) => s + i.quantity, 0);
  const overReturnItems = containerItems.filter((i) => overReturnQty(i.productId) > 0);
  const hasSale = cart.length > 0;
  // A return without a sale needs a customer and is never part of an assignment (FR-CON-008).
  const isReturnOnly = !hasSale && totalReturnQty > 0 && !!selectedCustomer && !fulfillAssignment;
  const canProceedToStep3 = !!locationId && (hasSale || isReturnOnly);

  const step2ButtonLabel = !hasSale && !isReturnOnly
    ? (selectedCustomer && !fulfillAssignment ? 'Pilih produk atau kontainer kosong' : 'Pilih minimal satu produk')
    : !locationId
      ? 'Pilih lokasi stok terlebih dahulu'
      : hasSale ? 'Lanjut ke Konfirmasi' : 'Lanjut: Pengembalian Kontainer';

  function advanceToStep3() {
    if (!canProceedToStep3) return;
    if (hasSale) setPaidAmount(String(total));
    setStep(3);
  }

  // ── Submit ───────────────────────────────────────────────────────────────────
  async function doCreate() {
    if (settlementBlock?.blocked) {
      showToast(settlementBlock.message ?? 'Selesaikan settlement sebelumnya dulu.', 'error');
      return;
    }

    setSaving(true);
    const containerReturnsArr = containerItems.map(({ productId, quantity }) => ({ productId, quantity }));
    const debtAmt = parseFloat(debtPaymentAmount);
    try {
      if (fulfillAssignment) {
        await assignmentService.fulfill(fulfillAssignment.id, {
          items: cart.map((c) => ({ productId: c.productId, quantity: c.quantity, unitPrice: c.unitPrice })),
          paidAmount: paid,
          paymentMethod: paymentMethod,
          notes: notes.trim() || undefined,
          containerReturns: containerReturnsArr.length > 0 ? containerReturnsArr : undefined,
          debtPaymentAmount: debtAmt > 0 ? debtAmt : undefined,
        });
        showToast('Penugasan berhasil diselesaikan.');
      } else {
        await transactionService.create({
          transactionType: txType,
          customerId: selectedCustomer?.id,
          locationId: locationId || undefined,
          items: cart.map((c) => ({ productId: c.productId, quantity: c.quantity, unitPrice: c.unitPrice })),
          paidAmount: paid,
          paymentMethod: paymentMethod,
          notes: notes.trim() || undefined,
          containerReturns: containerReturnsArr.length > 0 ? containerReturnsArr : undefined,
          debtPaymentAmount: debtAmt > 0 ? debtAmt : undefined,
        });
        showToast('Transaksi berhasil dibuat.');
      }
      closeOverlay();
      load();
    } catch (err) {
      showToast(getErrorMessage(err, 'Gagal menyimpan transaksi.'), 'error');
    } finally {
      setSaving(false);
    }
  }

  function computeTxWarnings(): string[] {
    if (!locationId) return [];
    const warnings: string[] = [];
    for (const item of cart) {
      const product = products.find((p) => p.id === item.productId);
      const level = stockLevels.find(
        (l) => l.productId === item.productId && l.locationId === locationId
      );
      const available = !level
        ? 0
        : product?.category === 'refillable'
          ? (level.quantityFilled ?? 0)
          : (level.quantityTotal ?? 0);
      if (available - item.quantity < 0) {
        warnings.push(`${item.productName}: tersedia ${available}, diminta ${item.quantity}`);
      }
    }
    return warnings;
  }

  /** FR-CON-008 — empties handed back without a sale: not a transaction, so no payment and no stock check. */
  async function doCreateReturn() {
    if (!selectedCustomer) return;
    setSaving(true);
    try {
      await containerLoanService.createReturn({
        customerId: selectedCustomer.id,
        locationId,
        items: containerItems.map(({ productId, quantity }) => ({ productId, quantity })),
        note: notes.trim() || undefined,
      });
      showToast('Pengembalian kontainer berhasil dicatat.');
      closeOverlay();
      load();
    } catch (err) {
      showToast(getErrorMessage(err, 'Gagal menyimpan pengembalian kontainer.'), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleCreate() {
    if (isReturnOnly) { await doCreateReturn(); return; }
    if (cart.length === 0) { showToast('Tambahkan minimal satu produk.', 'error'); return; }

    // Mandatory notes when the kurir delivers different quantities than assigned
    if (fulfillAssignment) {
      const hasPartialDelivery =
        cart.some((c) => {
          const orig = fulfillAssignment.items.find((i) => i.productId === c.productId);
          return !orig || orig.quantity !== c.quantity;
        }) ||
        fulfillAssignment.items.some((i) => !cart.find((c) => c.productId === i.productId));
      if (hasPartialDelivery && !notes.trim()) {
        showToast('Catatan wajib diisi jika jumlah pengiriman berbeda dari penugasan.', 'error');
        return;
      }
    }

    const warnings = computeTxWarnings();
    if (warnings.length > 0) {
      setTxWarnings(warnings);
      setTxConfirmOpen(true);
      return;
    }
    await doCreate();
  }

  // ── Payment ──────────────────────────────────────────────────────────────────
  async function handleAddPayment() {
    if (!paymentTx || !paymentAmount) return;
    setSaving(true);
    try {
      await transactionService.addPayment(paymentTx.id, parseFloat(paymentAmount));
      showToast('Pembayaran berhasil dicatat.');
      setPaymentTx(null); setPaymentAmount(''); load();
    } catch {
      showToast('Terjadi kesalahan. Silakan coba lagi.', 'error');
    } finally { setSaving(false); }
  }

  // ── Cancel a return without a sale (owner) — reversing any of its movements reverts the whole batch ──
  async function handleCancelReturnConfirm() {
    if (!cancelReturn) return;
    setCancellingReturn(true);
    try {
      await stockService.reverseMovement(cancelReturn.items[0].movementId);
      showToast('Pengembalian kontainer berhasil dibatalkan.');
      setCancelReturn(null); load();
    } catch (err) {
      showToast(getErrorMessage(err, 'Terjadi kesalahan. Silakan coba lagi.'), 'error');
    } finally { setCancellingReturn(false); }
  }

  // ── Detail (container returns come from the detail endpoint) ────────────────
  async function openDetail(tx: Transaction) {
    setDetailTx(tx);
    setDetailReturns(null);
    try {
      const detail = await transactionService.get(tx.id);
      setDetailReturns({ txId: tx.id, items: detail.containerReturns ?? [] });
    } catch {
      setDetailReturns({ txId: tx.id, items: [] });
    }
  }

  // ── Cancel ───────────────────────────────────────────────────────────────────
  async function handleCancelConfirm() {
    if (!cancelTx) return;
    setCancelling(true);
    try {
      await transactionService.updateStatus(cancelTx.id, 'cancelled');
      showToast('Transaksi berhasil dibatalkan.');
      setCancelTx(null); load();
    } catch {
      showToast('Terjadi kesalahan. Silakan coba lagi.', 'error');
    } finally { setCancelling(false); }
  }

  // ── Fulfillment (open overlay pre-filled with assignment) ────────────────────
  async function openFulfillment(assignment: DeliveryAssignment) {
    const customer = customers.find((c) => c.id === assignment.customerId) ?? null;
    setFulfillAssignment(assignment);
    setSelectedCustomer(customer);
    setCustomerSearch('');
    setCart(assignment.items.map((i) => ({
      productId: i.productId, productName: i.productName, quantity: i.quantity, unitPrice: i.unitPrice,
    })));
    setProductSearch('');
    setTxType('delivery');
    // Pre-fill from assignment location; fall back to kurir's own vehicle
    const truck = locations.find((l) => l.type === 'vehicle' && l.assignedTo === user?.id && l.isActive);
    setLocationId(assignment.locationId ?? truck?.id ?? '');
    setPaymentMethod('cash');
    setPaidAmount('');
    setNotes('');
    setSkipCustomer(false);
    setDebtPaymentAmount('');
    setStep2Tab('products'); setContainerOverrides({}); setContainerSearch('');
    const [pricing, balances] = await Promise.all([
      fetchCustomerPricing(assignment.customerId),
      fetchContainerBalances(assignment.customerId),
    ]);
    setCustomerPricing(pricing);
    setContainerBalances(balances);
    setStep(2);
    setOverlayOpen(true);
  }

  // ── Assignment overlay helpers ────────────────────────────────────────────────
  function openAssignmentOverlay() {
    setAssignStep(1);
    setAssignKurir(null);
    setAssignCustomer(null);
    setAssignKurirSearch('');
    setAssignCustomerSearch('');
    setAssignCart([]);
    setAssignProductSearch('');
    setAssignNotes('');
    setAssignCustomerPricing([]);
    setAssignLocationId('');
    setAssignmentOverlayOpen(true);
  }

  async function advanceAssignToStep2() {
    if (assignCustomer) {
      setAssignCustomerPricing(await fetchCustomerPricing(assignCustomer.id));
    }
    setAssignStep(2);
  }

  function closeAssignmentOverlay() { setAssignmentOverlayOpen(false); }

  function incrementAssignQty(prod: Product) {
    setAssignCart((prev) => {
      const existing = prev.find((c) => c.productId === prod.id);
      if (existing) return prev.map((c) => c.productId === prod.id ? { ...c, quantity: c.quantity + 1 } : c);
      return [...prev, { productId: prod.id, productName: prod.name, quantity: 1, unitPrice: effectivePrice(prod.id, assignCustomerPricing) }];
    });
  }

  function decrementAssignQty(productId: string) {
    setAssignCart((prev) => {
      const existing = prev.find((c) => c.productId === productId);
      if (!existing) return prev;
      if (existing.quantity <= 1) return prev.filter((c) => c.productId !== productId);
      return prev.map((c) => c.productId === productId ? { ...c, quantity: c.quantity - 1 } : c);
    });
  }

  function setAssignQtyDirect(prod: Product, val: number) {
    if (val <= 0) {
      setAssignCart((prev) => prev.filter((c) => c.productId !== prod.id));
    } else {
      setAssignCart((prev) => {
        const existing = prev.find((c) => c.productId === prod.id);
        if (existing) return prev.map((c) => c.productId === prod.id ? { ...c, quantity: val } : c);
        return [...prev, { productId: prod.id, productName: prod.name, quantity: val, unitPrice: effectivePrice(prod.id, assignCustomerPricing) }];
      });
    }
  }

  function assignCartQty(productId: string): number {
    return assignCart.find((c) => c.productId === productId)?.quantity ?? 0;
  }

  async function handleCreateAssignment() {
    if (!assignKurir || !assignCustomer) { showToast('Pilih kurir dan pelanggan.', 'error'); return; }
    if (!assignLocationId) { showToast('Pilih lokasi stok.', 'error'); return; }
    if (assignCart.length === 0) { showToast('Tambahkan minimal satu produk.', 'error'); return; }
    setAssignSaving(true);
    try {
      await assignmentService.create({
        kurirId: assignKurir.id,
        customerId: assignCustomer.id,
        locationId: assignLocationId,
        items: assignCart.map((c) => ({ productId: c.productId, quantity: c.quantity, unitPrice: c.unitPrice })),
        notes: assignNotes.trim() || undefined,
      });
      showToast('Penugasan berhasil dibuat.');
      closeAssignmentOverlay();
      load();
    } catch (err) {
      showToast(getErrorMessage(err, 'Gagal membuat penugasan.'), 'error');
    } finally {
      setAssignSaving(false);
    }
  }

  async function handleCancelAssignmentConfirm() {
    if (!cancelAssignment) return;
    setCancellingAssignment(true);
    try {
      await assignmentService.cancel(cancelAssignment.id);
      showToast('Penugasan berhasil dibatalkan.');
      setCancelAssignment(null); load();
    } catch (err) {
      showToast(getErrorMessage(err, 'Terjadi kesalahan. Silakan coba lagi.'), 'error');
    } finally { setCancellingAssignment(false); }
  }

  // ── Derived ──────────────────────────────────────────────────────────────────
  const typeOptions = [
    ...(isOwner || isKasir ? [{ value: 'counter', label: 'Kasir (Counter)' }] : []),
    ...(isOwner || isKurir ? [{ value: 'delivery', label: 'Pengiriman' }] : []),

  ];

  const filteredCustomers = customers.filter((c) =>
    c.name.toLowerCase().includes(customerSearch.toLowerCase()) ||
    (c.phone ?? '').includes(customerSearch)
  );

  const filteredProducts = products.filter((p) =>
    p.name.toLowerCase().includes(productSearch.toLowerCase())
  );

  const filteredRefillables = refillableProducts.filter((p) =>
    p.name.toLowerCase().includes(containerSearch.toLowerCase())
  );

  const filteredAssignKurirUsers = kurirUsers.filter((u) =>
    u.name.toLowerCase().includes(assignKurirSearch.toLowerCase())
  );

  const filteredAssignCustomers = customers.filter((c) =>
    c.name.toLowerCase().includes(assignCustomerSearch.toLowerCase()) ||
    (c.phone ?? '').includes(assignCustomerSearch)
  );

  const filteredAssignProducts = products.filter((p) =>
    p.name.toLowerCase().includes(assignProductSearch.toLowerCase())
  );

  const assignTotal = assignCart.reduce((s, c) => s + c.quantity * c.unitPrice, 0);

  // ── Render ───────────────────────────────────────────────────────────────────
  return (
    <div className={styles.page}>
      <div className={styles.container}>
        <div className={styles.header}>
          <h1 className={styles.title}>Transaksi</h1>
          <div className={styles.headerActions}>
            {/* FR-STL — kurir/kasir cannot reach the Lainnya hub (owner-only) and never see this
                entry point elsewhere, so give them a permanent one here. The owner keeps using
                Lainnya → Tutup Kas. */}
            {(isKurir || isKasir) && (
              <Button variant="secondary" size="sm" onClick={() => navigate('/settlement')}>
                Tutup Kas
              </Button>
            )}
            {(isOwner || isKasir) && (
              <Button variant="secondary" size="sm" onClick={openAssignmentOverlay}>+ Penugasan</Button>
            )}
            <Button onClick={openOverlay} size="sm" disabled={!!settlementBlock?.blocked}>
              + Transaksi Baru
            </Button>
          </div>
        </div>

        {settlementBlock?.blocked && (
          <div className={styles.blockBanner} role="alert">
            <div>
              <strong>Belum bisa mencatat transaksi baru.</strong>
              <p>{settlementBlock.message}</p>
            </div>
            <Button size="sm" variant="secondary" onClick={() => navigate('/settlement')}>
              Buka Tutup Kas
            </Button>
          </div>
        )}

        {/* Date filter — FR-TXN-015 */}
        <div className={styles.dateFilterRow}>
          <input
            type="date"
            className={styles.dateInput}
            value={selectedDate}
            max={getTodayWIB()}
            onChange={(e) => { if (e.target.value) { setSelectedDate(e.target.value); setLoading(true); } }}
          />
          {selectedDate !== getTodayWIB() && (
            <button className={styles.todayBtn} onClick={() => { setSelectedDate(getTodayWIB()); setLoading(true); }}>
              Hari Ini
            </button>
          )}
        </div>

        {/* Status filter tabs */}
        <div className={styles.tabsRow}>
          {STATUS_TABS.map((tab) => (
            <button
              key={tab.value}
              className={[styles.tab, statusFilter === tab.value ? styles.tabActive : ''].join(' ')}
              onClick={() => setStatusFilter(tab.value)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Owner type filter */}
        {isOwner && statusFilter !== 'penugasan' && (
          <div className={styles.filterRow}>
            <Select
              label=""
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              options={[
                { value: 'all', label: 'Semua Tipe' },
                { value: 'counter', label: 'Kasir (Counter)' },
                { value: 'delivery', label: 'Pengiriman' },
              ]}
            />
          </div>
        )}

        {loading && <div className={styles.loadingWrap}><Spinner /></div>}

        {/* Assignment list */}
        {!loading && statusFilter === 'penugasan' && assignments.length === 0 && (
          <EmptyState message="Belum ada penugasan." />
        )}
        {!loading && statusFilter === 'penugasan' && assignments.length > 0 && (
          <div className={styles.assignmentList}>
            {assignments.map((a) => (
              <div key={a.id} className={styles.assignmentCard}>
                <div className={styles.txTop}>
                  <Badge variant={a.status === 'pending' ? 'pending' : a.status === 'fulfilled' ? 'completed' : 'cancelled'}>
                    {ASSIGNMENT_STATUS_LABELS[a.status]}
                  </Badge>
                  <span className={styles.txDate}>{formatDate(a.createdAt)}</span>
                </div>
                <div className={styles.assignmentBody}>
                  <p className={styles.assignmentCustomer}>{a.customerName}</p>
                  <p className={styles.assignmentKurir}>Kurir: {a.kurirName}</p>
                  {a.locationName && <p className={styles.assignmentKurir}>Lokasi: {a.locationName}</p>}
                  <p className={styles.assignmentItemsText}>
                    {a.items.map((i) => `${i.quantity}× ${i.productName}`).join(', ')}
                  </p>
                  {a.notes && <p className={styles.assignmentNotes}>{a.notes}</p>}
                </div>
                {a.status === 'pending' && (
                  <div className={styles.txActions}>
                    {isKurir && (
                      <button
                        className={[styles.txActionBtn, styles.payBtn].join(' ')}
                        onClick={() => openFulfillment(a)}
                      >
                        Proses
                      </button>
                    )}
                    {(isOwner || isKasir) && (
                      <button
                        className={[styles.txActionBtn, styles.cancelBtn].join(' ')}
                        onClick={() => setCancelAssignment(a)}
                      >
                        Batalkan
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Transaction list (plus returns without a sale, FR-CON-008) */}
        {!loading && statusFilter !== 'penugasan' && listEntries.length === 0 && <EmptyState message="Belum ada transaksi." />}

        {!loading && statusFilter !== 'penugasan' && listEntries.length > 0 && (
          <div className={styles.txList}>
            {listEntries.map((entry) => {
              if (entry.kind === 'return') {
                const ret = entry.ret;
                return (
                  <div key={`return-${ret.batchId}`} className={[styles.txCard, ret.isReversed ? styles.returnCardReversed : ''].join(' ')}>
                    <div className={styles.txTop}>
                      <div className={styles.txMeta}>
                        <Badge variant="empty">Kontainer Kosong</Badge>
                        <Badge variant={ret.isReversed ? 'cancelled' : 'completed'}>
                          {TRANSACTION_STATUS_LABELS[ret.isReversed ? 'cancelled' : 'completed']}
                        </Badge>
                      </div>
                      <span className={styles.txDate}>{formatDate(ret.createdAt)}</span>
                    </div>
                    <div className={styles.txBody}>
                      <p className={styles.txCustomer}>{ret.customerName}</p>
                      <p className={styles.txLocation}>
                        {ret.locationName}{isOwner ? ` · ${ret.staffName}` : ''}
                      </p>
                      <p className={styles.returnItemsText}>
                        {ret.items.map((i) => `${i.quantity}× ${i.productName}`).join(', ')}
                      </p>
                      {ret.note && <p className={styles.returnNote}>{ret.note}</p>}
                    </div>
                    {isOwner && !ret.isReversed && (
                      <div className={styles.txActions}>
                        <button
                          className={[styles.txActionBtn, styles.cancelBtn].join(' ')}
                          onClick={() => setCancelReturn(ret)}
                        >
                          Batalkan
                        </button>
                      </div>
                    )}
                  </div>
                );
              }

              const tx = entry.tx;
              const debtAmt = tx.totalAmount - tx.paidAmount;
              return (
                <div key={tx.id} className={styles.txCard}>
                  <div className={styles.txTop}>
                    <div className={styles.txMeta}>
                      <Badge variant={tx.transactionType as 'delivery' | 'counter'}>
                        {TRANSACTION_TYPE_LABELS[tx.transactionType]}
                      </Badge>
                      <Badge variant={tx.status as 'pending' | 'completed' | 'cancelled'}>
                        {TRANSACTION_STATUS_LABELS[tx.status]}
                      </Badge>
                    </div>
                    <span className={styles.txDate}>{formatDate(tx.createdAt)}</span>
                  </div>

                  <div className={styles.txBody}>
                    {tx.customerName && <p className={styles.txCustomer}>{tx.customerName}</p>}
                    {tx.locationName && <p className={styles.txLocation}>{tx.locationName}</p>}
                    {debtAmt > 0 && tx.status !== 'cancelled' && (
                      <p className={styles.debtBadge}>Ada utang: {formatCurrency(debtAmt)}</p>
                    )}
                    <div className={styles.txAmounts}>
                      <div>
                        <span className={styles.amountLabel}>Total</span>
                        <span className={styles.amountValue}>{formatCurrency(tx.totalAmount)}</span>
                      </div>
                      <div>
                        <span className={styles.amountLabel}>Dibayar</span>
                        <span className={[styles.amountValue, debtAmt > 0 ? styles.debtAmt : ''].join(' ')}>
                          {formatCurrency(tx.paidAmount)}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className={styles.txActions}>
                    <button className={styles.txActionBtn} onClick={() => openDetail(tx)}>Detail</button>
                    {tx.paidAmount < tx.totalAmount && tx.status !== 'cancelled' && (
                      <button
                        className={[styles.txActionBtn, styles.payBtn].join(' ')}
                        onClick={() => { setPaymentTx(tx); setPaymentAmount(''); }}
                      >
                        + Bayar
                      </button>
                    )}
                    {/* FR-STL-008 — editing is the fix path, so it stays available while a user is
                        blocked by Gate A; the backend freezes an approved day. */}
                    {tx.status !== 'cancelled' && (isOwner || tx.staffId === user?.id) && (
                      <button
                        className={styles.txActionBtn}
                        onClick={() => setEditTx(tx)}
                      >
                        Ubah
                      </button>
                    )}
                    {tx.status !== 'cancelled' && isOwner && (
                      <button
                        className={[styles.txActionBtn, styles.cancelBtn].join(' ')}
                        onClick={() => setCancelTx(tx)}
                      >
                        Batalkan
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* FR-STL-008 — correct a transaction before its day is approved */}
      {editTx && (
        <EditTransactionModal
          key={editTx.id}
          transaction={editTx}
          products={products}
          onClose={() => setEditTx(null)}
          onSaved={() => {
            setEditTx(null);
            void load();
          }}
        />
      )}

      {/* ── 3-Step Overlay ─────────────────────────────────────────────────────── */}
      {overlayOpen && (
        <div className={styles.overlay}>
          <div className={styles.overlayHeader}>
            <button className={styles.overlayBack} onClick={goBack} aria-label="Kembali">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="20" height="20">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <span className={styles.overlayTitle}>
              {step === 1 ? 'Pilih Pelanggan' : step === 2
                ? (fulfillAssignment
                    ? `Proses — ${fulfillAssignment.customerName}`
                    : selectedCustomer ? `Produk — ${selectedCustomer.name}` : 'Pilih Produk')
                : (fulfillAssignment
                    ? `Konfirmasi — ${fulfillAssignment.customerName}`
                    : isReturnOnly && selectedCustomer
                      ? `Pengembalian — ${selectedCustomer.name}`
                      : selectedCustomer ? `Konfirmasi — ${selectedCustomer.name}` : 'Konfirmasi (Tanpa Pelanggan)')}
            </span>
            <div className={styles.steps}>
              {([1, 2, 3] as const).map((s, i) => (
                <div key={s} className={styles.stepGroup}>
                  {i > 0 && (
                    <div className={[styles.stepLine, step > s - 1 ? styles.stepLineDone : ''].join(' ')} />
                  )}
                  <div className={[
                    styles.stepDot,
                    step === s ? styles.stepActive : step > s ? styles.stepDone : '',
                  ].join(' ')}>
                    {step > s ? '✓' : s}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Step 1: Customer */}
          {step === 1 && (
            <>
              <div className={styles.overlayBody}>
                <div className={styles.searchWrap}>
                  <Input
                    label=""
                    placeholder="Cari nama atau nomor HP..."
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                    autoFocus
                  />
                </div>
                {filteredCustomers.length === 0 && <EmptyState message="Tidak ada pelanggan yang ditemukan." />}
                <ul className={styles.customerList}>
                  {filteredCustomers.map((c) => (
                    <li key={c.id}>
                      <button
                        className={[styles.customerRow, selectedCustomer?.id === c.id ? styles.customerRowSelected : ''].join(' ')}
                        onClick={() => setSelectedCustomer(c)}
                      >
                        <div className={styles.customerInfo}>
                          <div className={styles.customerNameRow}>
                            <span className={styles.customerName}>{c.name}</span>
                            {isOwner && c.isConfidential && <Badge variant="confidential">Konfidensial</Badge>}
                          </div>
                          {c.phone && <span className={styles.customerPhone}>{c.phone}</span>}
                          {(c.outstandingDebt ?? 0) > 0 && (
                            <span className={styles.customerDebt}>Hutang: {formatCurrency(c.outstandingDebt!)}</span>
                          )}
                        </div>
                        {selectedCustomer?.id === c.id && (
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="20" height="20" className={styles.checkIcon}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                          </svg>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
              <div className={styles.overlayFooter}>
                <Button
                  onClick={advanceToStep2}
                  disabled={!selectedCustomer}
                  style={{ width: '100%' }}
                >
                  {selectedCustomer ? `Lanjut: ${selectedCustomer.name}` : 'Pilih pelanggan terlebih dahulu'}
                </Button>
                {(isKasir || isOwner) && (
                  <button
                    className={styles.skipCustomerBtn}
                    onClick={handleSkipCustomer}
                  >
                    Lewati (Tanpa Pelanggan)
                  </button>
                )}
              </div>
            </>
          )}

          {/* Step 2: Products */}
          {step === 2 && (
            <>
              <div className={styles.overlayBody}>
                <div className={styles.step2Controls}>
                  {isOwner ? (
                    <>
                      <Select
                        label="Tipe Transaksi"
                        value={txType}
                        onChange={(e) => setTxType(e.target.value)}
                        options={typeOptions}
                      />
                      <Select
                        label="Lokasi Stok"
                        value={locationId}
                        onChange={(e) => setLocationId(e.target.value)}
                        options={locations.map((l) => ({ value: l.id, label: l.name }))}
                        placeholder="Pilih lokasi..."
                      />
                    </>
                  ) : (
                    <div className={styles.lockedFields}>
                      <div className={styles.lockedField}>
                        <span className={styles.lockedLabel}>Tipe Transaksi</span>
                        <span className={styles.lockedValue}>{TRANSACTION_TYPE_LABELS[txType] ?? txType}</span>
                      </div>
                      <div className={styles.lockedField}>
                        <span className={styles.lockedLabel}>Lokasi Stok</span>
                        <span className={styles.lockedValue}>
                          {locations.find((l) => l.id === locationId)?.name ?? 'Belum ditentukan'}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
                {/* Refillable warning when no customer */}
                {skipCustomer && cart.some((c) => {
                  const prod = products.find((p) => p.id === c.productId);
                  return prod?.category === 'refillable';
                }) && (
                  <div className={styles.warningBanner}>
                    Tanpa pelanggan — pinjaman kontainer tidak dicatat; kontainer kosong yang diterima tetap masuk stok kosong.
                  </div>
                )}

                {/* Produk / Kontainer Kosong toggle (FR-TXN-001) */}
                {showContainerTab && (
                  <div className={styles.step2Tabs} role="tablist" aria-label="Produk atau kontainer kosong">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={step2Tab === 'products'}
                      className={[styles.step2Tab, step2Tab === 'products' ? styles.step2TabActive : ''].join(' ')}
                      onClick={() => setStep2Tab('products')}
                    >
                      Produk{hasSale ? ` (${cart.reduce((s, c) => s + c.quantity, 0)})` : ''}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={step2Tab === 'containers'}
                      className={[styles.step2Tab, step2Tab === 'containers' ? styles.step2TabActive : ''].join(' ')}
                      onClick={() => setStep2Tab('containers')}
                    >
                      Kontainer Kosong{totalReturnQty > 0 ? ` (${totalReturnQty})` : ''}
                    </button>
                  </div>
                )}

                {(!showContainerTab || step2Tab === 'products') && (
                  <>
                    <div className={styles.searchWrap}>
                      <Input
                        label=""
                        placeholder="Cari produk..."
                        value={productSearch}
                        onChange={(e) => setProductSearch(e.target.value)}
                      />
                    </div>
                    {filteredProducts.length === 0 && <EmptyState message="Tidak ada produk aktif." />}
                    <ul className={styles.productList}>
                      {filteredProducts.map((prod) => {
                        const qty = cartQty(prod.id);
                        const price = effectivePrice(prod.id, customerPricing);
                        return (
                          <li key={prod.id} className={styles.productRow}>
                            <div className={styles.productInfo}>
                              <span className={styles.productName}>{prod.name}</span>
                              <span className={styles.productPrice}>
                                {formatCurrency(price)}
                                {price !== prod.basePrice && (
                                  <span className={styles.basePriceStrike}> ({formatCurrency(prod.basePrice)})</span>
                                )}
                                {' '}/ {prod.unit}
                              </span>
                            </div>
                            <div className={styles.qtyControl}>
                              <button
                                className={styles.qtyBtn}
                                onClick={() => decrementQty(prod.id)}
                                disabled={qty === 0}
                                aria-label="Kurangi"
                              >−</button>
                              <input
                                type="number"
                                className={styles.qtyInput}
                                value={qty === 0 ? '' : qty}
                                min={0}
                                onChange={(e) => setQtyDirect(prod, parseInt(e.target.value) || 0)}
                                aria-label={`Jumlah ${prod.name}`}
                              />
                              <button
                                className={styles.qtyBtn}
                                onClick={() => incrementQty(prod)}
                                aria-label="Tambah"
                              >+</button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}

                {/* Empty containers received — any refillable product, independent of the cart (FR-CON-002/009) */}
                {showContainerTab && step2Tab === 'containers' && (
                  <>
                    {!selectedCustomer && (
                      <div className={styles.infoBanner}>
                        Tanpa pelanggan, kontainer kosong hanya menambah stok kosong dan hanya dapat dicatat bersama penjualan.
                      </div>
                    )}
                    <p className={styles.containerHint}>
                      Bisa lebih dari jumlah yang dijual jika pelanggan memberikan kontainer ekstra.
                    </p>
                    <div className={styles.searchWrap}>
                      <Input
                        label=""
                        placeholder="Cari produk..."
                        value={containerSearch}
                        onChange={(e) => setContainerSearch(e.target.value)}
                      />
                    </div>
                    {filteredRefillables.length === 0 && <EmptyState message="Tidak ada produk refillable aktif." />}
                    <ul className={styles.productList}>
                      {filteredRefillables.map((prod) => {
                        const qty = returnQty(prod.id);
                        const sold = cartQty(prod.id);
                        const net = containerBalance(prod.id);
                        const excess = overReturnQty(prod.id);
                        return (
                          <li key={prod.id} className={styles.productRow}>
                            <div className={styles.productInfo}>
                              <span className={styles.productName}>{prod.name}</span>
                              {selectedCustomer && (
                                <span className={[
                                  styles.containerBalance,
                                  net > 0 ? styles.containerBalancePositive : net < 0 ? styles.containerBalanceNegative : '',
                                ].join(' ')}>
                                  {describeContainerBalance(net, prod.unit)}
                                </span>
                              )}
                              {sold > 0 && (
                                <span className={styles.productPrice}>Terjual di transaksi ini: {sold} {prod.unit}</span>
                              )}
                              {excess > 0 && (
                                <span className={styles.overReturnNote}>
                                  Melebihi pinjaman — {excess} {prod.unit} akan tercatat sebagai kontainer milik pelanggan.
                                </span>
                              )}
                            </div>
                            <div className={styles.qtyControl}>
                              <button
                                className={styles.qtyBtn}
                                onClick={() => setReturnQty(prod.id, qty - 1)}
                                disabled={qty === 0}
                                aria-label={`Kurangi kontainer kosong ${prod.name}`}
                              >−</button>
                              <input
                                type="number"
                                className={styles.qtyInput}
                                value={qty === 0 ? '' : qty}
                                min={0}
                                onChange={(e) => setReturnQty(prod.id, parseInt(e.target.value) || 0)}
                                aria-label={`Jumlah kontainer kosong ${prod.name}`}
                              />
                              <button
                                className={styles.qtyBtn}
                                onClick={() => setReturnQty(prod.id, qty + 1)}
                                aria-label={`Tambah kontainer kosong ${prod.name}`}
                              >+</button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </div>
              <div className={styles.overlayFooter}>
                <div className={styles.footerTotal}>
                  {hasSale || totalReturnQty === 0 ? (
                    <><span>Total</span><strong>{formatCurrency(total)}</strong></>
                  ) : (
                    <><span>Kontainer Kosong</span><strong>{totalReturnQty} unit</strong></>
                  )}
                </div>
                <Button
                  onClick={advanceToStep3}
                  disabled={!canProceedToStep3}
                  style={{ width: '100%' }}
                >
                  {step2ButtonLabel}
                </Button>
              </div>
            </>
          )}

          {/* Step 3: Confirmation — return without a sale (FR-CON-008): no payment */}
          {step === 3 && isReturnOnly && selectedCustomer && (
            <>
              <div className={styles.overlayBody}>
                <div className={styles.summaryCard}>
                  <div className={styles.summaryRow}>
                    <span>Pelanggan</span>
                    <strong>{selectedCustomer.name}</strong>
                  </div>
                  <div className={styles.summaryRow}>
                    <span>Lokasi</span>
                    <span>{locations.find((l) => l.id === locationId)?.name ?? '—'}</span>
                  </div>
                  {containerItems.map((item) => (
                    <div key={item.productId} className={styles.summaryRow}>
                      <span className={styles.summaryContainerName}>
                        {item.productName}
                        <small className={styles.summaryContainerAfter}>
                          Setelah ini: {describeContainerBalance(containerBalanceAfter(item.productId), item.unit)}
                        </small>
                      </span>
                      <span>{item.quantity} {item.unit}</span>
                    </div>
                  ))}
                  <div className={[styles.summaryRow, styles.summaryTotal].join(' ')}>
                    <span>Total Kontainer Kosong</span>
                    <strong>{totalReturnQty} unit</strong>
                  </div>
                </div>

                {overReturnItems.length > 0 && (
                  <div className={styles.warningBanner}>
                    {overReturnItems.map((i) => (
                      <p key={i.productId}>
                        {i.productName}: melebihi pinjaman — {overReturnQty(i.productId)} {i.unit} akan tercatat sebagai kontainer milik pelanggan.
                      </p>
                    ))}
                  </div>
                )}

                <div className={styles.notesWrap}>
                  <label className={styles.notesLabel}>Catatan (opsional)</label>
                  <textarea
                    className={styles.notesArea}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={3}
                    maxLength={255}
                    placeholder="Tambahkan catatan..."
                  />
                </div>
              </div>
              <div className={styles.overlayFooter}>
                <Button onClick={handleCreate} loading={saving} style={{ width: '100%' }}>
                  Simpan Pengembalian
                </Button>
              </div>
            </>
          )}

          {/* Step 3: Confirmation — sale */}
          {step === 3 && !isReturnOnly && (
            <>
              <div className={styles.overlayBody}>
                  <div className={styles.summaryCard}>
                  <div className={styles.summaryRow}>
                    <span>Pelanggan</span>
                    <strong>{selectedCustomer?.name ?? 'Tanpa Pelanggan'}</strong>
                  </div>
                  <div className={styles.summaryRow}>
                    <span>Tipe</span>
                    <span>{TRANSACTION_TYPE_LABELS[txType as keyof typeof TRANSACTION_TYPE_LABELS] ?? txType}</span>
                  </div>
                  {cart.map((item) => (
                    <div key={item.productId} className={styles.summaryRow}>
                      <span>{item.productName} × {item.quantity}</span>
                      <span>{formatCurrency(item.quantity * item.unitPrice)}</span>
                    </div>
                  ))}
                  <div className={[styles.summaryRow, styles.summaryTotal].join(' ')}>
                    <span>Total</span>
                    <strong>{formatCurrency(total)}</strong>
                  </div>
                </div>

                {/* Empty containers received — entered in Langkah 2 (FR-CON-002) */}
                {containerItems.length > 0 && (
                  <div className={styles.containerSummary}>
                    <div className={styles.containerSummaryHeader}>
                      <p className={styles.containerReturnTitle}>Kontainer Kosong Diterima</p>
                      <button
                        type="button"
                        className={styles.containerEditBtn}
                        onClick={() => { setStep2Tab('containers'); setStep(2); }}
                      >
                        Ubah
                      </button>
                    </div>
                    {containerItems.map((item) => (
                      <div key={item.productId} className={styles.containerSummaryRow}>
                        <span>{item.productName}</span>
                        <strong>{item.quantity} {item.unit}</strong>
                      </div>
                    ))}
                  </div>
                )}
                {overReturnItems.length > 0 && (
                  <div className={styles.warningBanner}>
                    {overReturnItems.map((i) => (
                      <p key={i.productId}>
                        {i.productName}: melebihi pinjaman — {overReturnQty(i.productId)} {i.unit} akan tercatat sebagai kontainer milik pelanggan.
                      </p>
                    ))}
                  </div>
                )}

                <div className={styles.payMethodSection}>
                  <p className={styles.payMethodLabel}>Metode Pembayaran</p>
                  <div className={styles.payMethodBtns}>
                    {(['cash', 'transfer', 'qris'] as PaymentMethod[]).map((m) => (
                      <button
                        key={m}
                        className={[styles.payMethodBtn, paymentMethod === m ? styles.payMethodActive : ''].join(' ')}
                        onClick={() => setPaymentMethod(m)}
                      >
                        {PAYMENT_LABELS[m]}
                      </button>
                    ))}
                  </div>
                </div>

                {paymentMethod === 'qris' && (
                  <div className={styles.qrisBanner}>
                    Integrasi gateway QRIS akan hadir di Fase 2. Tandai pembayaran secara manual untuk saat ini.
                  </div>
                )}

                {/* Customer outstanding debt indicator */}
                {selectedCustomer && (selectedCustomer.outstandingDebt ?? 0) > 0 && (
                  <div className={styles.debtBox}>
                    <span>Total Hutang Pelanggan</span>
                    <strong>{formatCurrency(selectedCustomer.outstandingDebt!)}</strong>
                  </div>
                )}

                <Input
                  label="Jumlah Dibayar (Rp)"
                  currency
                  min="0"
                  value={paidAmount}
                  onChange={(e) => setPaidAmount(e.target.value)}
                />

                {debt > 0 && (
                  <p className={styles.debtHint}>Sisa utang transaksi ini: <strong>{formatCurrency(debt)}</strong></p>
                )}

                {/* Old debt payment field */}
                {selectedCustomer && (selectedCustomer.outstandingDebt ?? 0) > 0 && (
                  <Input
                    label="Bayar Hutang Lama (Rp, opsional)"
                    currency
                    min="0"
                    value={debtPaymentAmount}
                    onChange={(e) => setDebtPaymentAmount(e.target.value)}
                  />
                )}

                <div className={styles.notesWrap}>
                  <label className={styles.notesLabel}>Catatan (opsional)</label>
                  <textarea
                    className={styles.notesArea}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={3}
                    placeholder="Tambahkan catatan..."
                  />
                </div>
              </div>
              <div className={styles.overlayFooter}>
                <Button onClick={handleCreate} loading={saving} style={{ width: '100%' }}>
                  Kirim Transaksi
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Detail Modal */}
      {detailTx && (
        <Modal
          isOpen={!!detailTx}
          onClose={() => setDetailTx(null)}
          title="Detail Transaksi"
          footer={<Button variant="ghost" onClick={() => setDetailTx(null)}>Tutup</Button>}
        >
          <div className={styles.detailSection}>
            <div className={styles.detailRow}><span>Tipe</span><Badge variant={detailTx.transactionType as 'delivery' | 'counter'}>{TRANSACTION_TYPE_LABELS[detailTx.transactionType]}</Badge></div>
            <div className={styles.detailRow}><span>Status</span><Badge variant={detailTx.status as 'pending' | 'completed' | 'cancelled'}>{TRANSACTION_STATUS_LABELS[detailTx.status]}</Badge></div>
            {detailTx.customerName && <div className={styles.detailRow}><span>Pelanggan</span><strong>{detailTx.customerName}</strong></div>}
            {detailTx.locationName && <div className={styles.detailRow}><span>Lokasi</span><span>{detailTx.locationName}</span></div>}
            {detailTx.paymentMethod && <div className={styles.detailRow}><span>Pembayaran</span><span>{PAYMENT_LABELS[detailTx.paymentMethod]}</span></div>}
            {detailTx.notes && <div className={styles.detailRow}><span>Catatan</span><span>{detailTx.notes}</span></div>}
            <div className={styles.detailRow}><span>Dibuat oleh</span><span>{detailTx.staffName}</span></div>
            <div className={styles.detailRow}><span>Waktu</span><span>{formatDate(detailTx.createdAt)}</span></div>
          </div>
          <div className={styles.detailItems}>
            <h4 className={styles.detailSubtitle}>Item</h4>
            {detailTx.items.map((item, i) => (
              <div key={i} className={styles.detailItem}>
                <span>{item.productName}</span>
                <span>{item.quantity} × {formatCurrency(item.unitPrice)}</span>
                <strong>{formatCurrency(item.subtotal)}</strong>
              </div>
            ))}
            <div className={styles.detailTotal}><span>Total</span><strong>{formatCurrency(detailTx.totalAmount)}</strong></div>
            <div className={styles.detailTotal}><span>Dibayar</span><span>{formatCurrency(detailTx.paidAmount)}</span></div>
            {detailTx.paidAmount < detailTx.totalAmount && (
              <div className={[styles.detailTotal, styles.debtRow].join(' ')}>
                <span>Sisa Hutang</span><strong>{formatCurrency(detailTx.totalAmount - detailTx.paidAmount)}</strong>
              </div>
            )}
          </div>
          {/* FR-TXN-008 — empty containers received, from the detail endpoint */}
          {detailReturns?.txId === detailTx.id && detailReturns.items.length > 0 && (
            <div className={styles.detailItems}>
              <h4 className={styles.detailSubtitle}>Kontainer Kosong Diterima</h4>
              {detailReturns.items.map((item) => (
                <div key={item.productId} className={styles.detailItem}>
                  <span>{item.productName}</span>
                  <strong>{item.quantity}</strong>
                </div>
              ))}
            </div>
          )}
        </Modal>
      )}

      {/* Add Payment Modal */}
      <Modal
        isOpen={!!paymentTx}
        onClose={() => setPaymentTx(null)}
        title="Tambah Pembayaran"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPaymentTx(null)} disabled={saving}>Batal</Button>
            <Button onClick={handleAddPayment} loading={saving}>Bayar</Button>
          </>
        }
      >
        {paymentTx && (
          <div className={styles.paymentForm}>
            <p className={styles.paymentDebt}>
              Sisa hutang: <strong>{formatCurrency(paymentTx.totalAmount - paymentTx.paidAmount)}</strong>
            </p>
            <Input
              label="Jumlah Bayar (Rp)"
              currency
              min="1"
              value={paymentAmount}
              onChange={(e) => setPaymentAmount(e.target.value)}
              required
              autoFocus
            />
          </div>
        )}
      </Modal>

      {/* Cancel Confirm */}
      <ConfirmDialog
        isOpen={!!cancelTx}
        onClose={() => setCancelTx(null)}
        onConfirm={handleCancelConfirm}
        title="Batalkan Transaksi"
        message="Batalkan transaksi ini? Stok akan dikembalikan secara otomatis."
        confirmText="Ya, Batalkan"
        loading={cancelling}
      />

      {/* Cancel a return without a sale (owner) — FR-CON-008 */}
      <ConfirmDialog
        isOpen={!!cancelReturn}
        onClose={() => setCancelReturn(null)}
        onConfirm={handleCancelReturnConfirm}
        title="Batalkan Pengembalian Kontainer"
        message="Batalkan pengembalian kontainer ini? Stok kosong di lokasi dan saldo kontainer pelanggan akan dikembalikan."
        confirmText="Ya, Batalkan"
        loading={cancellingReturn}
      />

      {/* Cancel Assignment Confirm */}
      <ConfirmDialog
        isOpen={!!cancelAssignment}
        onClose={() => setCancelAssignment(null)}
        onConfirm={handleCancelAssignmentConfirm}
        title="Batalkan Penugasan"
        message="Batalkan penugasan ini? Tindakan ini tidak dapat diurungkan."
        confirmText="Ya, Batalkan"
        loading={cancellingAssignment}
      />

      {/* Negative stock warning for transaction/fulfillment — hard block */}
      <ConfirmDialog
        isOpen={txConfirmOpen}
        onClose={() => setTxConfirmOpen(false)}
        title="Stok Tidak Mencukupi"
        message={`Beberapa produk tidak memiliki stok yang cukup:\n\n${txWarnings.map((w) => `\u2022 ${w}`).join('\n')}\n\nKurangi jumlah produk untuk melanjutkan.`}
        cancelText="Tutup"
      />

      {/* ── Assignment Creation Overlay (2-step) ─────────────────────────────────── */}
      {assignmentOverlayOpen && (
        <div className={styles.overlay}>
          <div className={styles.overlayHeader}>
            <button
              className={styles.overlayBack}
              onClick={() => assignStep === 2 ? setAssignStep(1) : closeAssignmentOverlay()}
              aria-label="Kembali"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="20" height="20">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <span className={styles.overlayTitle}>
              {assignStep === 1 ? 'Buat Penugasan' : 'Pilih Produk'}
            </span>
            <div className={styles.steps}>
              {([1, 2] as const).map((s, i) => (
                <div key={s} className={styles.stepGroup}>
                  {i > 0 && (
                    <div className={[styles.stepLine, assignStep > s - 1 ? styles.stepLineDone : ''].join(' ')} />
                  )}
                  <div className={[
                    styles.stepDot,
                    assignStep === s ? styles.stepActive : assignStep > s ? styles.stepDone : '',
                  ].join(' ')}>
                    {assignStep > s ? '✓' : s}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Assign Step 1: Select Kurir + Customer */}
          {assignStep === 1 && (
            <>
              <div className={styles.overlayBody}>
                <p className={styles.lockedLabel} style={{ fontWeight: 600, marginBottom: 4 }}>Pilih Kurir</p>
                <div className={styles.searchWrap}>
                  <Input
                    label=""
                    placeholder="Cari kurir..."
                    value={assignKurirSearch}
                    onChange={(e) => setAssignKurirSearch(e.target.value)}
                    autoFocus
                  />
                </div>
                {filteredAssignKurirUsers.length === 0 && <EmptyState message="Tidak ada kurir aktif." />}
                <ul className={styles.customerList}>
                  {filteredAssignKurirUsers.map((u) => (
                    <li key={u.id}>
                      <button
                        className={[styles.customerRow, assignKurir?.id === u.id ? styles.customerRowSelected : ''].join(' ')}
                        onClick={() => setAssignKurir(u)}
                      >
                        <div className={styles.customerInfo}>
                          <span className={styles.customerName}>{u.name}</span>
                        </div>
                        {assignKurir?.id === u.id && (
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="20" height="20" className={styles.checkIcon}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                          </svg>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
                
                <p className={styles.lockedLabel} style={{ fontWeight: 600, marginTop: 16, marginBottom: 4 }}>Pilih Lokasi Stok</p>
                <ul className={styles.customerList}>
                  {locations.map((l) => (
                    <li key={l.id}>
                      <button
                        className={[styles.customerRow, assignLocationId === l.id ? styles.customerRowSelected : ''].join(' ')}
                        onClick={() => setAssignLocationId(l.id)}
                      >
                        <div className={styles.customerInfo}>
                          <span className={styles.customerName}>{l.name}</span>
                          <span className={styles.customerPhone}>{l.type === 'warehouse' ? 'Gudang' : 'Kendaraan'}</span>
                        </div>
                        {assignLocationId === l.id && (
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="20" height="20" className={styles.checkIcon}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                          </svg>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>

                <p className={styles.lockedLabel} style={{ fontWeight: 600, marginTop: 16, marginBottom: 4 }}>Pilih Pelanggan</p>
                <div className={styles.searchWrap}>
                  <Input
                    label=""
                    placeholder="Cari nama atau nomor HP..."
                    value={assignCustomerSearch}
                    onChange={(e) => setAssignCustomerSearch(e.target.value)}
                  />
                </div>
                {filteredAssignCustomers.length === 0 && <EmptyState message="Tidak ada pelanggan." />}
                <ul className={styles.customerList}>
                  {filteredAssignCustomers.map((c) => (
                    <li key={c.id}>
                      <button
                        className={[styles.customerRow, assignCustomer?.id === c.id ? styles.customerRowSelected : ''].join(' ')}
                        onClick={() => setAssignCustomer(c)}
                      >
                        <div className={styles.customerInfo}>
                          <div className={styles.customerNameRow}>
                            <span className={styles.customerName}>{c.name}</span>
                            {isOwner && c.isConfidential && <Badge variant="confidential">Konfidensial</Badge>}
                          </div>
                          {c.phone && <span className={styles.customerPhone}>{c.phone}</span>}
                          {(c.outstandingDebt ?? 0) > 0 && (
                            <span className={styles.customerDebt}>Hutang: {formatCurrency(c.outstandingDebt!)}</span>
                          )}
                        </div>
                        {assignCustomer?.id === c.id && (
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="20" height="20" className={styles.checkIcon}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                          </svg>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
              <div className={styles.overlayFooter}>
                <Button
                  onClick={advanceAssignToStep2}
                  disabled={!assignKurir || !assignCustomer}
                  style={{ width: '100%' }}
                >
                  {assignKurir && assignCustomer
                    ? `Lanjut: ${assignKurir.name} → ${assignCustomer.name}`
                    : 'Pilih kurir dan pelanggan'}
                </Button>
              </div>
            </>
          )}

          {/* Assign Step 2: Products + Notes */}
          {assignStep === 2 && (
            <>
              <div className={styles.overlayBody}>
                <div className={styles.lockedFields}>
                  <div className={styles.lockedField}>
                    <span className={styles.lockedLabel}>Kurir</span>
                    <span className={styles.lockedValue}>{assignKurir?.name}</span>
                  </div>
                  <div className={styles.lockedField}>
                    <span className={styles.lockedLabel}>Pelanggan</span>
                    <span className={styles.lockedValue}>{assignCustomer?.name}</span>
                  </div>
                  <div className={styles.lockedField}>
                    <span className={styles.lockedLabel}>Lokasi Stok</span>
                    <span className={styles.lockedValue}>{locations.find((l) => l.id === assignLocationId)?.name ?? '—'}</span>
                  </div>
                </div>
                <div className={styles.searchWrap}>
                  <Input
                    label=""
                    placeholder="Cari produk..."
                    value={assignProductSearch}
                    onChange={(e) => setAssignProductSearch(e.target.value)}
                    autoFocus
                  />
                </div>
                {filteredAssignProducts.length === 0 && <EmptyState message="Tidak ada produk aktif." />}
                <ul className={styles.productList}>
                  {filteredAssignProducts.map((prod) => {
                    const qty = assignCartQty(prod.id);
                    const price = effectivePrice(prod.id, assignCustomerPricing);
                    return (
                      <li key={prod.id} className={styles.productRow}>
                        <div className={styles.productInfo}>
                          <span className={styles.productName}>{prod.name}</span>
                          <span className={styles.productPrice}>
                            {formatCurrency(price)}
                            {price !== prod.basePrice && (
                              <span className={styles.basePriceStrike}> ({formatCurrency(prod.basePrice)})</span>
                            )}
                            {' '}/ {prod.unit}
                          </span>
                        </div>
                        <div className={styles.qtyControl}>
                          <button className={styles.qtyBtn} onClick={() => decrementAssignQty(prod.id)} disabled={qty === 0} aria-label="Kurangi">−</button>
                          <input
                            type="number"
                            className={styles.qtyInput}
                            value={qty === 0 ? '' : qty}
                            min={0}
                            onChange={(e) => setAssignQtyDirect(prod, parseInt(e.target.value) || 0)}
                            aria-label={`Jumlah ${prod.name}`}
                          />
                          <button className={styles.qtyBtn} onClick={() => incrementAssignQty(prod)} aria-label="Tambah">+</button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                <div className={styles.notesWrap}>
                  <label className={styles.notesLabel}>Catatan untuk kurir (opsional)</label>
                  <textarea
                    className={styles.notesArea}
                    value={assignNotes}
                    onChange={(e) => setAssignNotes(e.target.value)}
                    rows={3}
                    placeholder="Mis: prioritas pagi, minta bukti foto, dsb."
                  />
                </div>
              </div>
              <div className={styles.overlayFooter}>
                <div className={styles.footerTotal}>
                  <span>Estimasi Total</span>
                  <strong>{formatCurrency(assignTotal)}</strong>
                </div>
                <Button
                  onClick={handleCreateAssignment}
                  loading={assignSaving}
                  disabled={assignCart.length === 0}
                  style={{ width: '100%' }}
                >
                  {assignCart.length === 0 ? 'Pilih minimal satu produk' : 'Simpan Penugasan'}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
