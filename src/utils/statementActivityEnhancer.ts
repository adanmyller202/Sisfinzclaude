import { onAuthStateChanged } from 'firebase/auth';
import { collection, doc, onSnapshot, setDoc } from 'firebase/firestore';
import { auth, db } from '../firebase/config';
import { CurrencyCode } from '../types';
import { formatCurrency } from './currency';

const DETAIL_OVERLAY_ID = 'sisfinz-statement-detail-overlay';
const GROUPED_ROOT_ID = 'sisfinz-grouped-statement-root';
const GROUPED_STYLE_ID = 'sisfinz-grouped-statement-styles';

interface CachedAccount {
  id: string;
  name: string;
  currency: CurrencyCode;
  currentBalance: number;
}

interface CachedBill {
  id: string;
  name: string;
  amount: number;
  category: string;
  dueDate?: string;
  startMonth?: string;
  accountId?: string;
  investmentSavingId?: string;
  exceptions?: Record<string, any>;
  excludedMonths?: string[];
}

interface CachedIncome {
  id: string;
  name: string;
  amount: number;
  category: string;
  expectedDate?: string;
  startMonth?: string;
  accountId?: string;
  accountDistributions?: Array<{ accountId: string; amount: number }>;
  exceptions?: Record<string, any>;
  excludedMonths?: string[];
}

interface CachedExpense {
  id: string;
  name: string;
  amount: number;
  category: string;
  date?: string;
  createdAt?: string;
  accountId?: string;
  accountDistributions?: Array<{ accountId: string; amount: number }>;
  isRefund?: boolean;
  isRefunded?: boolean;
}

interface CachedStatus {
  id: string;
  itemId: string;
  itemType: 'bill' | 'income';
  month: string;
  isCompleted: boolean;
  completedAt?: string;
  accountId?: string;
  amount?: number;
}

interface CachedAdjustment {
  id: string;
  accountId: string;
  accountName: string;
  currency: CurrencyCode;
  previousBalance?: number;
  newBalance?: number;
  amountDelta: number;
  date: string;
  createdAt: string;
  actionType?: 'deleted' | 'unchecked' | 'manual';
  sourceKind?: 'bill' | 'income' | 'expense' | 'account';
  sourceId?: string;
  sourceName?: string;
  sourceCategory?: string;
  sourceMonth?: string;
  realAccountName?: string;
}

interface CachedTransfer {
  id: string;
  fromAccountName?: string;
  toAccountName?: string;
  amount: number;
  date?: string;
  createdAt?: string;
}

interface ParsedStatementRow {
  title: string;
  displayTitle: string;
  detail: string;
  categoryPill: string;
  accountMeta: string;
  dateLabel: string;
  dateYMD: string;
  timeHHMM: string;
  amountText: string;
  direction: 'in' | 'out' | 'transfer';
  kind: 'income' | 'expense' | 'bill' | 'transfer' | 'saving' | 'adjustment' | 'reversal';
}

let initialized = false;
let currentUid: string | null = null;
let unsubs: Array<() => void> = [];

const accountsMap = new Map<string, CachedAccount>();
const billsMap = new Map<string, CachedBill>();
const incomesMap = new Map<string, CachedIncome>();
const expensesMap = new Map<string, CachedExpense>();
const statusMap = new Map<string, CachedStatus>();
const adjustmentsMap = new Map<string, CachedAdjustment>();
const transfersMap = new Map<string, CachedTransfer>();

let seededAccounts = false;
let seededBills = false;
let seededIncomes = false;
let seededExpenses = false;
let seededStatuses = false;

// Deduplication guard so deleting a bill + its monthly_status never logs twice
const recentEventKeys = new Map<string, number>();

function sanitizePayload<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeText(str: string): string {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function formatLocalDateYYYYMMDD(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatTimeHHMMFromIso(iso?: string): string {
  if (!iso || iso.length < 16 || !iso.includes('T')) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatMonthShort(yyyyMm?: string): string {
  if (!yyyyMm || !/^\d{4}-\d{2}$/.test(yyyyMm)) return '';
  const [y, m] = yyyyMm.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, 1);
  const label = dt.toLocaleDateString('pt-BR', { month: 'short', year: 'numeric' });
  return label.replace(/\.$/, '');
}

function markEventKey(key: string): boolean {
  const now = Date.now();
  for (const [k, ts] of recentEventKeys.entries()) {
    if (now - ts > 12000) recentEventKeys.delete(k);
  }
  if (recentEventKeys.has(key)) return false;
  recentEventKeys.set(key, now);
  return true;
}

function getAccountById(accountId?: string): CachedAccount | null {
  if (accountId && accountsMap.has(accountId)) {
    return accountsMap.get(accountId)!;
  }
  const first = accountsMap.values().next().value;
  return first || null;
}

function buildMovementLabel(params: {
  actionType: 'deleted' | 'unchecked';
  sourceKind: 'bill' | 'income' | 'expense';
  sourceName: string;
  sourceMonth?: string;
  accountName: string;
}): string {
  const actionPrefix =
    params.actionType === 'deleted'
      ? params.sourceKind === 'bill'
        ? 'Exclusão de fatura'
        : params.sourceKind === 'expense'
        ? 'Exclusão de despesa'
        : 'Exclusão de receita'
      : params.sourceKind === 'bill'
      ? 'Estorno de fatura'
      : 'Estorno de receita';

  const monthTag = params.sourceMonth ? ` (${formatMonthShort(params.sourceMonth)})` : '';
  const accPart = params.accountName ? ` · ${params.accountName}` : '';
  return `${actionPrefix} • ${params.sourceName}${monthTag}${accPart}`;
}

async function recordBalanceMovementInStatement(params: {
  dedupKey: string;
  actionType: 'deleted' | 'unchecked';
  sourceKind: 'bill' | 'income' | 'expense';
  sourceId: string;
  sourceName: string;
  sourceCategory?: string;
  sourceMonth?: string;
  amountDelta: number;
  accountId?: string;
}) {
  const uid = currentUid || auth.currentUser?.uid;
  if (!uid) return;
  const delta = Math.round((Number(params.amountDelta) || 0) * 100) / 100;
  if (Math.abs(delta) < 0.01) return;
  if (!markEventKey(params.dedupKey)) return;

  const acc = getAccountById(params.accountId);
  const realAccountName = acc?.name || 'Conta';
  const currency: CurrencyCode = acc?.currency || 'ARS';
  const currentBal = Number(acc?.currentBalance ?? 0);
  const now = new Date();
  const adjustmentId = `adj_rev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const displayLabel = buildMovementLabel({
    actionType: params.actionType,
    sourceKind: params.sourceKind,
    sourceName: params.sourceName,
    sourceMonth: params.sourceMonth,
    accountName: realAccountName,
  });

  const payload: CachedAdjustment & { userId: string } = {
    id: adjustmentId,
    userId: uid,
    accountId: acc?.id || params.accountId || '',
    accountName: displayLabel,
    realAccountName,
    currency,
    previousBalance: Math.round((currentBal - delta) * 100) / 100,
    newBalance: currentBal,
    amountDelta: delta,
    date: formatLocalDateYYYYMMDD(now),
    createdAt: now.toISOString(),
    actionType: params.actionType,
    sourceKind: params.sourceKind,
    sourceId: params.sourceId,
    sourceName: params.sourceName,
    sourceCategory: params.sourceCategory || '',
    sourceMonth: params.sourceMonth || '',
  };

  try {
    await setDoc(
      doc(db, 'users', uid, 'account_adjustments', adjustmentId),
      sanitizePayload(payload)
    );
  } catch (err) {
    console.warn('[statementActivityEnhancer] Could not record movement:', err);
  }
}

function handleBillRemoved(bill: CachedBill) {
  const completedForBill: CachedStatus[] = [];
  for (const st of statusMap.values()) {
    if (st.itemType === 'bill' && st.itemId === bill.id && st.isCompleted) {
      completedForBill.push(st);
    }
  }

  for (const st of completedForBill) {
    const occ = bill.exceptions?.[st.month];
    if (occ?.investmentSavingId || bill.investmentSavingId) continue;
    const amt = Number(st.amount ?? occ?.amount ?? bill.amount) || 0;
    if (amt <= 0) continue;

    void recordBalanceMovementInStatement({
      dedupKey: `bill_${bill.id}_${st.month}`,
      actionType: 'deleted',
      sourceKind: 'bill',
      sourceId: bill.id,
      sourceName: bill.name,
      sourceCategory: bill.category,
      sourceMonth: st.month,
      amountDelta: +amt,
      accountId: st.accountId || occ?.accountId || bill.accountId,
    });
  }
}

function handleBillModified(prev: CachedBill, next: CachedBill) {
  const prevExcluded = new Set(prev.excludedMonths || []);
  const nextExcluded = new Set(next.excludedMonths || []);
  const newlyDeletedMonths = new Set<string>();

  for (const m of nextExcluded) {
    if (!prevExcluded.has(m)) newlyDeletedMonths.add(m);
  }
  for (const [m, exc] of Object.entries(next.exceptions || {})) {
    if (exc?.isDeleted && !prev.exceptions?.[m]?.isDeleted) {
      newlyDeletedMonths.add(m);
    }
  }

  for (const month of newlyDeletedMonths) {
    const st = Array.from(statusMap.values()).find(
      (s) => s.itemType === 'bill' && s.itemId === next.id && s.month === month && s.isCompleted
    );
    if (!st) continue;
    const occ = prev.exceptions?.[month];
    const amt = Number(st.amount ?? occ?.amount ?? prev.amount) || 0;
    if (amt <= 0) continue;

    void recordBalanceMovementInStatement({
      dedupKey: `bill_${next.id}_${month}`,
      actionType: 'deleted',
      sourceKind: 'bill',
      sourceId: next.id,
      sourceName: prev.name,
      sourceCategory: prev.category,
      sourceMonth: month,
      amountDelta: +amt,
      accountId: st.accountId || occ?.accountId || prev.accountId,
    });
  }
}

function handleIncomeRemoved(income: CachedIncome) {
  const completedForIncome: CachedStatus[] = [];
  for (const st of statusMap.values()) {
    if (st.itemType === 'income' && st.itemId === income.id && st.isCompleted) {
      completedForIncome.push(st);
    }
  }

  for (const st of completedForIncome) {
    const occ = income.exceptions?.[st.month];
    const amt = Number(st.amount ?? occ?.amount ?? income.amount) || 0;
    if (amt <= 0) continue;

    void recordBalanceMovementInStatement({
      dedupKey: `income_${income.id}_${st.month}`,
      actionType: 'deleted',
      sourceKind: 'income',
      sourceId: income.id,
      sourceName: income.name,
      sourceCategory: income.category,
      sourceMonth: st.month,
      amountDelta: -amt,
      accountId:
        st.accountId ||
        income.accountId ||
        income.accountDistributions?.[0]?.accountId,
    });
  }
}

function handleIncomeModified(prev: CachedIncome, next: CachedIncome) {
  const prevExcluded = new Set(prev.excludedMonths || []);
  const nextExcluded = new Set(next.excludedMonths || []);
  const newlyDeletedMonths = new Set<string>();

  for (const m of nextExcluded) {
    if (!prevExcluded.has(m)) newlyDeletedMonths.add(m);
  }
  for (const [m, exc] of Object.entries(next.exceptions || {})) {
    if (exc?.isDeleted && !prev.exceptions?.[m]?.isDeleted) {
      newlyDeletedMonths.add(m);
    }
  }

  for (const month of newlyDeletedMonths) {
    const st = Array.from(statusMap.values()).find(
      (s) => s.itemType === 'income' && s.itemId === next.id && s.month === month && s.isCompleted
    );
    if (!st) continue;
    const occ = prev.exceptions?.[month];
    const amt = Number(st.amount ?? occ?.amount ?? prev.amount) || 0;
    if (amt <= 0) continue;

    void recordBalanceMovementInStatement({
      dedupKey: `income_${next.id}_${month}`,
      actionType: 'deleted',
      sourceKind: 'income',
      sourceId: next.id,
      sourceName: prev.name,
      sourceCategory: prev.category,
      sourceMonth: month,
      amountDelta: -amt,
      accountId:
        st.accountId ||
        prev.accountId ||
        prev.accountDistributions?.[0]?.accountId,
    });
  }
}

function handleExpenseRemoved(expense: CachedExpense) {
  if (expense.isRefund || expense.isRefunded) return;
  const amt = Number(expense.amount) || 0;
  if (amt <= 0) return;
  const month = (expense.date || expense.createdAt || '').slice(0, 7);

  void recordBalanceMovementInStatement({
    dedupKey: `expense_${expense.id}`,
    actionType: 'deleted',
    sourceKind: 'expense',
    sourceId: expense.id,
    sourceName: expense.name,
    sourceCategory: expense.category,
    sourceMonth: month,
    amountDelta: +amt,
    accountId: expense.accountId || expense.accountDistributions?.[0]?.accountId,
  });
}

function handleStatusReverted(prevStatus: CachedStatus, wasRemoved: boolean) {
  if (!prevStatus.isCompleted) return;
  window.setTimeout(() => {
    const key = `${prevStatus.itemType}_${prevStatus.itemId}_${prevStatus.month}`;
    if (recentEventKeys.has(key)) return;

    if (prevStatus.itemType === 'bill') {
      const bill = billsMap.get(prevStatus.itemId);
      const isParentDeleted =
        !bill ||
        Boolean(bill.exceptions?.[prevStatus.month]?.isDeleted) ||
        Boolean(bill.excludedMonths?.includes(prevStatus.month));
      const amt =
        Number(
          prevStatus.amount ??
            bill?.exceptions?.[prevStatus.month]?.amount ??
            bill?.amount
        ) || 0;
      if (amt <= 0) return;

      void recordBalanceMovementInStatement({
        dedupKey: key,
        actionType: isParentDeleted || wasRemoved ? 'deleted' : 'unchecked',
        sourceKind: 'bill',
        sourceId: prevStatus.itemId,
        sourceName: bill?.name || 'Fatura',
        sourceCategory: bill?.category,
        sourceMonth: prevStatus.month,
        amountDelta: +amt,
        accountId: prevStatus.accountId || bill?.accountId,
      });
    } else if (prevStatus.itemType === 'income') {
      const income = incomesMap.get(prevStatus.itemId);
      const isParentDeleted =
        !income ||
        Boolean(income.exceptions?.[prevStatus.month]?.isDeleted) ||
        Boolean(income.excludedMonths?.includes(prevStatus.month));
      const amt =
        Number(
          prevStatus.amount ??
            income?.exceptions?.[prevStatus.month]?.amount ??
            income?.amount
        ) || 0;
      if (amt <= 0) return;

      void recordBalanceMovementInStatement({
        dedupKey: key,
        actionType: isParentDeleted || wasRemoved ? 'deleted' : 'unchecked',
        sourceKind: 'income',
        sourceId: prevStatus.itemId,
        sourceName: income?.name || 'Receita',
        sourceCategory: income?.category,
        sourceMonth: prevStatus.month,
        amountDelta: -amt,
        accountId: prevStatus.accountId || income?.accountId,
      });
    }
  }, 380);
}

// ============================================================================
// DATE PARSING & DAILY GROUPING HELPERS
// ============================================================================

const MONTH_NAME_MAP: Record<string, string> = {
  janeiro: '01', enero: '01', january: '01', jan: '01', ene: '01',
  fevereiro: '02', febrero: '02', february: '02', fev: '02', feb: '02',
  marco: '03', marzo: '03', march: '03', mar: '03',
  abril: '04', april: '04', abr: '04', apr: '04',
  maio: '05', mayo: '05', may: '05', mai: '05',
  junho: '06', junio: '06', june: '06', jun: '06',
  julho: '07', julio: '07', july: '07', jul: '07',
  agosto: '08', august: '08', ago: '08', aug: '08',
  setembro: '09', septiembre: '09', september: '09', set: '09', sep: '09',
  outubro: '10', octubre: '10', october: '10', out: '10', oct: '10',
  novembro: '11', noviembre: '11', november: '11', nov: '11',
  dezembro: '12', diciembre: '12', december: '12', dez: '12', dic: '12', dec: '12',
};

function parseLocalizedDateToYMD(text: string): string | null {
  const norm = normalizeText(text).replace(/[.,]/g, ' ');
  const yearMatch = norm.match(/\b(20\d{2})\b/);
  if (!yearMatch) return null;
  const year = yearMatch[1];

  const tokens = norm.split(/\s+/).filter(Boolean);
  let month: string | null = null;
  let day: string | null = null;

  for (const tok of tokens) {
    if (!month && MONTH_NAME_MAP[tok]) {
      month = MONTH_NAME_MAP[tok];
    } else if (!day && /^\d{1,2}$/.test(tok)) {
      const n = Number(tok);
      if (n >= 1 && n <= 31) {
        day = String(n).padStart(2, '0');
      }
    }
  }

  if (!month || !day) return null;
  return `${year}-${month}-${day}`;
}

function detectLocaleLang(): 'es' | 'pt' {
  const headings = document.querySelectorAll('h3, button');
  for (const el of Array.from(headings)) {
    const t = normalizeText(el.textContent || '');
    if (t.includes('extracto') || t.includes('movimientos') || t.includes('cuentas')) {
      return 'es';
    }
    if (t.includes('extrato') || t.includes('movimentacoes') || t.includes('contas')) {
      return 'pt';
    }
  }
  return 'pt';
}

function formatMonthBanner(yyyyMm: string, lang: 'es' | 'pt'): string {
  if (!/^\d{4}-\d{2}$/.test(yyyyMm)) return yyyyMm.toUpperCase();
  const [y, m] = yyyyMm.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, 1);
  const locale = lang === 'es' ? 'es-ES' : 'pt-BR';
  const monthName = dt.toLocaleDateString(locale, { month: 'long' });
  const preposition = 'de';
  return `${monthName} ${preposition} ${y}`.toUpperCase();
}

function getDayColumnMeta(
  ymd: string,
  lang: 'es' | 'pt'
): { dayNum: string; subLabel: string; isToday: boolean; isYesterday: boolean } {
  const today = new Date();
  const todayYMD = formatLocalDateYYYYMMDD(today);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const yesterdayYMD = formatLocalDateYYYYMMDD(yesterday);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    return { dayNum: '--', subLabel: '', isToday: false, isYesterday: false };
  }

  const dayNum = ymd.slice(8, 10);
  if (ymd === todayYMD) {
    return {
      dayNum,
      subLabel: lang === 'es' ? 'HOY' : 'HOJE',
      isToday: true,
      isYesterday: false,
    };
  }
  if (ymd === yesterdayYMD) {
    return {
      dayNum,
      subLabel: lang === 'es' ? 'AYER' : 'ONTEM',
      isToday: false,
      isYesterday: true,
    };
  }

  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  const locale = lang === 'es' ? 'es-ES' : 'pt-BR';
  const weekday = dt
    .toLocaleDateString(locale, { weekday: 'short' })
    .replace(/\.$/, '')
    .slice(0, 3)
    .toUpperCase();

  return { dayNum, subLabel: weekday, isToday: false, isYesterday: false };
}

function resolveTimeForRow(
  titleNorm: string,
  detailNorm: string,
  dateYMD: string,
  parsedAmt: number,
  direction: 'in' | 'out' | 'transfer'
): string {
  // 1. Adjustments / reversals
  if (
    titleNorm.includes('ajuste de saldo') ||
    titleNorm.includes('exclusao') ||
    titleNorm.includes('estorno')
  ) {
    for (const adj of adjustmentsMap.values()) {
      if (
        adj.date === dateYMD &&
        Math.abs(Math.abs(adj.amountDelta) - parsedAmt) < 0.05
      ) {
        return formatTimeHHMMFromIso(adj.createdAt);
      }
    }
  }

  // 2. Transfers
  if (direction === 'transfer') {
    for (const tr of transfersMap.values()) {
      const trDate = (tr.date || tr.createdAt || '').slice(0, 10);
      if (trDate === dateYMD && Math.abs((Number(tr.amount) || 0) - parsedAmt) < 0.05) {
        return formatTimeHHMMFromIso(tr.createdAt);
      }
    }
  }

  // 3. Expenses
  if (direction === 'out') {
    for (const exp of expensesMap.values()) {
      const expDate = (exp.date || exp.createdAt || '').slice(0, 10);
      if (
        normalizeText(exp.name) === titleNorm &&
        expDate === dateYMD &&
        (parsedAmt <= 0 || Math.abs((Number(exp.amount) || 0) - parsedAmt) < 0.05)
      ) {
        return formatTimeHHMMFromIso(exp.createdAt);
      }
    }
  }

  // 4. Completed statuses (incomes / bills)
  for (const st of statusMap.values()) {
    if (!st.isCompleted || !st.completedAt) continue;
    const stDate = st.completedAt.slice(0, 10);
    if (stDate !== dateYMD) continue;
    if (direction === 'in' && st.itemType === 'income') {
      const inc = incomesMap.get(st.itemId);
      if (inc && normalizeText(inc.name) === titleNorm) {
        return formatTimeHHMMFromIso(st.completedAt);
      }
    } else if (direction === 'out' && st.itemType === 'bill') {
      const bill = billsMap.get(st.itemId);
      if (bill && normalizeText(bill.name) === titleNorm) {
        return formatTimeHHMMFromIso(st.completedAt);
      }
    }
  }

  // Suppress unused warning
  void detailNorm;
  return '';
}

function getKindSvgIcon(
  kind: ParsedStatementRow['kind'],
  direction: 'in' | 'out' | 'transfer'
): string {
  if (kind === 'transfer' || direction === 'transfer') {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m16 3 4 4-4 4"/><path d="M20 7H4"/><path d="m8 21-4-4 4-4"/><path d="M4 17h16"/></svg>`;
  }
  if (kind === 'reversal') {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>`;
  }
  if (kind === 'adjustment') {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/></svg>`;
  }
  if (direction === 'in') {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M17 7 7 17"/><path d="M17 17H7V7"/></svg>`;
  }
  return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>`;
}

function injectGroupedStatementStyles() {
  if (document.getElementById(GROUPED_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = GROUPED_STYLE_ID;
  style.textContent = `
    #${GROUPED_ROOT_ID} {
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .sf-stmt-month-group {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .sf-stmt-month-header {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 2px 4px;
    }
    .sf-stmt-month-label {
      font-size: 10.5px;
      font-weight: 900;
      letter-spacing: 0.09em;
      text-transform: uppercase;
      color: #047857;
      white-space: nowrap;
    }
    .dark .sf-stmt-month-label {
      color: #34d399;
    }
    .sf-stmt-month-line {
      flex: 1;
      height: 1px;
      background: linear-gradient(90deg, rgba(16, 185, 129, 0.25), transparent);
    }
    .sf-stmt-day-block {
      display: grid;
      grid-template-columns: 44px minmax(0, 1fr);
      gap: 10px;
      align-items: start;
      padding: 12px 12px 12px 10px;
      border-radius: 22px;
      background: rgba(255, 255, 255, 0.86);
      border: 1px solid rgba(16, 185, 129, 0.14);
      box-shadow: 0 4px 16px rgba(15, 23, 42, 0.04);
    }
    .dark .sf-stmt-day-block {
      background: rgba(15, 23, 42, 0.62);
      border-color: rgba(16, 185, 129, 0.18);
      box-shadow: 0 4px 18px rgba(0, 0, 0, 0.22);
    }
    .sf-stmt-day-col {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: flex-start;
      padding-top: 2px;
      user-select: none;
    }
    .sf-stmt-day-num {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 18px;
      font-weight: 900;
      line-height: 1.05;
      color: #0f172a;
      letter-spacing: -0.03em;
    }
    .dark .sf-stmt-day-num {
      color: #f8fafc;
    }
    .sf-stmt-day-col.is-today .sf-stmt-day-num {
      color: #059669;
    }
    .dark .sf-stmt-day-col.is-today .sf-stmt-day-num {
      color: #34d399;
    }
    .sf-stmt-day-sub {
      margin-top: 3px;
      font-size: 9px;
      font-weight: 900;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #64748b;
    }
    .dark .sf-stmt-day-sub {
      color: #94a3b8;
    }
    .sf-stmt-day-col.is-today .sf-stmt-day-sub {
      background: #ecfdf5;
      color: #047857;
      border: 1px solid #a7f3d0;
      padding: 1px 5px;
      border-radius: 9999px;
      font-size: 8px;
    }
    .dark .sf-stmt-day-col.is-today .sf-stmt-day-sub {
      background: rgba(16, 185, 129, 0.18);
      color: #6ee7b7;
      border-color: rgba(16, 185, 129, 0.35);
    }
    .sf-stmt-day-items {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .sf-stmt-item-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 6px;
      border-radius: 14px;
      cursor: pointer;
      transition: background-color 150ms ease, transform 130ms ease;
    }
    .sf-stmt-item-row + .sf-stmt-item-row {
      border-top: 1px solid rgba(226, 232, 240, 0.72);
      border-top-left-radius: 0;
      border-top-right-radius: 0;
      padding-top: 10px;
    }
    .dark .sf-stmt-item-row + .sf-stmt-item-row {
      border-top-color: rgba(51, 65, 85, 0.6);
    }
    .sf-stmt-item-row:hover {
      background: rgba(16, 185, 129, 0.07);
    }
    .sf-stmt-item-row:active {
      transform: scale(0.99);
    }
    .sf-stmt-item-left {
      min-width: 0;
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .sf-stmt-item-title {
      font-size: 13px;
      font-weight: 800;
      color: #0f172a;
      line-height: 1.25;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .dark .sf-stmt-item-title {
      color: #f8fafc;
    }
    .sf-stmt-item-meta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      min-width: 0;
    }
    .sf-stmt-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      max-width: 100%;
      padding: 2px 8px;
      border-radius: 9999px;
      font-size: 10px;
      font-weight: 800;
      line-height: 1.3;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sf-stmt-pill.tone-in {
      background: #ecfdf5;
      color: #047857;
      border: 1px solid #a7f3d0;
    }
    .dark .sf-stmt-pill.tone-in {
      background: rgba(16, 185, 129, 0.16);
      color: #6ee7b7;
      border-color: rgba(16, 185, 129, 0.3);
    }
    .sf-stmt-pill.tone-out {
      background: #fff1f2;
      color: #be123c;
      border: 1px solid #fecdd3;
    }
    .dark .sf-stmt-pill.tone-out {
      background: rgba(244, 63, 94, 0.16);
      color: #fda4af;
      border-color: rgba(244, 63, 94, 0.3);
    }
    .sf-stmt-pill.tone-transfer {
      background: #f0f9ff;
      color: #0369a1;
      border: 1px solid #bae6fd;
    }
    .dark .sf-stmt-pill.tone-transfer {
      background: rgba(14, 165, 233, 0.16);
      color: #7dd3fc;
      border-color: rgba(14, 165, 233, 0.3);
    }
    .sf-stmt-pill.tone-reversal {
      background: #fefce8;
      color: #a16207;
      border: 1px solid #fde047;
    }
    .dark .sf-stmt-pill.tone-reversal {
      background: rgba(234, 179, 8, 0.16);
      color: #fde047;
      border-color: rgba(234, 179, 8, 0.3);
    }
    .sf-stmt-subtext {
      font-size: 10px;
      font-weight: 700;
      color: #64748b;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 150px;
    }
    .dark .sf-stmt-subtext {
      color: #94a3b8;
    }
    .sf-stmt-time {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px;
      font-weight: 700;
      color: #94a3b8;
      white-space: nowrap;
    }
    .sf-stmt-item-right {
      flex-shrink: 0;
      text-align: right;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 2px;
    }
    .sf-stmt-amount {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      font-weight: 900;
      white-space: nowrap;
      letter-spacing: -0.02em;
    }
    .sf-stmt-amount.tone-in { color: #047857; }
    .dark .sf-stmt-amount.tone-in { color: #34d399; }
    .sf-stmt-amount.tone-out { color: #be123c; }
    .dark .sf-stmt-amount.tone-out { color: #fb7185; }
    .sf-stmt-amount.tone-transfer { color: #0369a1; }
    .dark .sf-stmt-amount.tone-transfer { color: #38bdf8; }
  `;
  document.head.appendChild(style);
}

// ============================================================================
// STATEMENT ROW CLICK NAVIGATION & DETAIL MODAL
// ============================================================================

function closeDetailOverlay() {
  const existing = document.getElementById(DETAIL_OVERLAY_ID);
  if (existing) existing.remove();
}

function parseDisplayedAmount(text: string): number {
  const cleaned = (text || '')
    .replace(/[^\d.,]/g, '')
    .trim();
  if (!cleaned) return 0;

  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  let normalized = cleaned;
  if (lastComma > lastDot) {
    normalized = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (lastDot > lastComma) {
    const decimals = cleaned.length - lastDot - 1;
    if (decimals === 3) {
      normalized = cleaned.replace(/\./g, '');
    } else {
      normalized = cleaned.replace(/,/g, '');
    }
  }
  const num = Number(normalized);
  return Number.isFinite(num) ? num : 0;
}

function detectCurrentDashboardMonth(): string | null {
  const candidates = document.querySelectorAll('span, h1, h2, h3, button, p');
  for (const el of Array.from(candidates)) {
    if ((el as HTMLElement).closest(`#${DETAIL_OVERLAY_ID}`)) continue;
    if ((el as HTMLElement).closest(`#${GROUPED_ROOT_ID}`)) continue;
    const raw = (el.textContent || '').trim();
    if (!raw || raw.length > 36) continue;
    const norm = normalizeText(raw);
    const yearMatch = norm.match(/\b(20\d{2})\b/);
    if (!yearMatch) continue;
    const words = norm.split(/[\s,/.-]+/).filter(Boolean);
    for (const w of words) {
      if (MONTH_NAME_MAP[w]) {
        return `${yearMatch[1]}-${MONTH_NAME_MAP[w]}`;
      }
    }
  }
  return null;
}

function getMonthDiff(fromYyyyMm: string, toYyyyMm: string): number {
  const [y1, m1] = fromYyyyMm.split('-').map(Number);
  const [y2, m2] = toYyyyMm.split('-').map(Number);
  if (!y1 || !m1 || !y2 || !m2) return 0;
  return (y2 - y1) * 12 + (m2 - m1);
}

function findDashboardMonthNavButtons(): {
  prevBtn: HTMLButtonElement;
  nextBtn: HTMLButtonElement;
} | null {
  const todayBtns = document.querySelectorAll<HTMLButtonElement>(
    'button[aria-pressed][aria-label]'
  );
  for (const todayBtn of Array.from(todayBtns)) {
    const aria = normalizeText(todayBtn.getAttribute('aria-label') || '');
    if (
      !aria.includes('mes atual') &&
      !aria.includes('mes actual') &&
      !aria.includes('current month')
    ) {
      continue;
    }
    const hostRow = todayBtn.parentElement;
    if (!hostRow) continue;
    const pillBox = hostRow.firstElementChild as HTMLElement | null;
    if (!pillBox || pillBox === todayBtn) continue;
    const buttons = pillBox.querySelectorAll<HTMLButtonElement>('button');
    if (buttons.length >= 2) {
      return { prevBtn: buttons[0], nextBtn: buttons[buttons.length - 1] };
    }
  }
  return null;
}

async function navigateDashboardToMonth(targetMonth?: string): Promise<void> {
  if (!targetMonth || !/^\d{4}-\d{2}$/.test(targetMonth)) return;
  const activeMonth = detectCurrentDashboardMonth();
  if (!activeMonth || activeMonth === targetMonth) return;

  const diff = getMonthDiff(activeMonth, targetMonth);
  if (diff === 0 || Math.abs(diff) > 18) return;

  const nav = findDashboardMonthNavButtons();
  if (!nav) return;

  const btn = diff > 0 ? nav.nextBtn : nav.prevBtn;
  const steps = Math.abs(diff);
  for (let i = 0; i < steps; i++) {
    btn.click();
    await new Promise((r) => window.setTimeout(r, 35));
  }
  await new Promise((r) => window.setTimeout(r, 120));
}

function clickFinanceTab(tabKind: 'incomes' | 'expenses' | 'bills' | 'savings'): boolean {
  const tabKeywords: Record<typeof tabKind, string[]> = {
    incomes: ['receitas', 'ingresos', 'incomes'],
    expenses: ['despesas', 'gastos', 'expenses'],
    bills: ['faturas', 'facturas', 'bills'],
    savings: ['cofrinhos', 'reservas', 'ahorros', 'cofres', 'savings'],
  };

  const keywords = tabKeywords[tabKind];
  const buttons = document.querySelectorAll<HTMLButtonElement>('button');
  for (const btn of Array.from(buttons)) {
    if (btn.closest('nav') || btn.closest(`#${DETAIL_OVERLAY_ID}`)) continue;
    const txt = normalizeText(btn.textContent || '');
    if (!txt || txt.length > 35) continue;
    if (txt.includes('proximas') || txt.includes('próximas')) continue;
    if (keywords.some((kw) => txt.includes(kw))) {
      btn.click();
      return true;
    }
  }
  return false;
}

function clickBottomNavAccounts(): boolean {
  const buttons = document.querySelectorAll<HTMLButtonElement>('nav button, button');
  for (const btn of Array.from(buttons)) {
    const txt = normalizeText(btn.textContent || '');
    if (txt === 'contas' || txt === 'cuentas' || txt === 'accounts') {
      btn.click();
      return true;
    }
  }
  return false;
}

function highlightAndOpenItemByTitle(title: string) {
  const targetNorm = normalizeText(title);
  if (!targetNorm) return;

  const tryLocate = (attempt: number) => {
    let bestCard: HTMLElement | null = null;
    const titleEls = document.querySelectorAll<HTMLElement>(
      'p.font-black, p.font-bold, h4, span.font-bold, span.font-black'
    );
    for (const el of Array.from(titleEls)) {
      if (el.closest('header, nav, [role="dialog"]')) continue;
      if (el.closest(`#${DETAIL_OVERLAY_ID}`) || el.closest(`#${GROUPED_ROOT_ID}`)) continue;
      const elNorm = normalizeText(el.textContent || '');
      if (!elNorm) continue;
      if (elNorm === targetNorm || (targetNorm.length >= 4 && elNorm.includes(targetNorm))) {
        const card =
          (el.closest('.rounded-2xl, .rounded-3xl, [class*="rounded-"]') as HTMLElement | null) ||
          el;
        if (card.querySelector('h3')?.textContent?.toLowerCase().includes('extrato')) continue;
        bestCard = card;
        break;
      }
    }

    if (!bestCard) {
      if (attempt < 5) {
        window.setTimeout(() => tryLocate(attempt + 1), 130);
      }
      return;
    }

    bestCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevTransition = bestCard.style.transition;
    const prevBoxShadow = bestCard.style.boxShadow;
    bestCard.style.transition = 'box-shadow 250ms ease, transform 250ms ease';
    bestCard.style.boxShadow = '0 0 0 3px #10b981, 0 12px 28px rgba(16, 185, 129, 0.25)';

    window.setTimeout(() => {
      bestCard!.style.boxShadow = prevBoxShadow;
      bestCard!.style.transition = prevTransition;
    }, 1800);

    window.setTimeout(() => {
      const clickableTitle =
        bestCard!.querySelector<HTMLElement>(
          '[role="button"], button[title*="Edit"], button[title*="Editar"]'
        ) || bestCard!;
      clickableTitle.click();
    }, 260);
  };

  window.setTimeout(() => tryLocate(0), 140);
}

function openDeletedMovementModal(adj: CachedAdjustment) {
  closeDetailOverlay();

  const overlay = document.createElement('div');
  overlay.id = DETAIL_OVERLAY_ID;
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:10085;display:flex;align-items:flex-end;justify-content:center;padding:0;background:rgba(15,23,42,0.55);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);';

  const card = document.createElement('div');
  card.style.cssText =
    'width:100%;max-width:min(100vw,430px);background:#ffffff;border-radius:28px 28px 0 0;box-shadow:0 28px 70px rgba(15,23,42,0.34);border:1px solid #d1fae5;overflow:hidden;font-family:inherit;box-sizing:border-box;';

  if (window.innerWidth >= 640) {
    overlay.style.alignItems = 'center';
    overlay.style.padding = '16px';
    card.style.borderRadius = '28px';
  }

  const isIn = adj.amountDelta > 0;
  const sign = isIn ? '+' : '−';
  const kindTitle =
    adj.actionType === 'deleted'
      ? adj.sourceKind === 'bill'
        ? 'Fatura excluída (Estorno)'
        : adj.sourceKind === 'expense'
        ? 'Despesa excluída (Estorno)'
        : 'Receita excluída (Estorno)'
      : adj.actionType === 'unchecked'
      ? adj.sourceKind === 'bill'
        ? 'Pagamento de fatura desmarcado'
        : 'Recebimento desmarcado'
      : 'Ajuste manual de saldo';

  const dateFormatted = adj.date
    ? new Date(`${adj.date}T12:00:00`).toLocaleDateString('pt-BR', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      })
    : '';

  const goTabKind: 'bills' | 'expenses' | 'incomes' | 'accounts' =
    adj.sourceKind === 'bill'
      ? 'bills'
      : adj.sourceKind === 'expense'
      ? 'expenses'
      : adj.sourceKind === 'income'
      ? 'incomes'
      : 'accounts';

  const goBtnLabel =
    goTabKind === 'bills'
      ? 'Ver Faturas'
      : goTabKind === 'expenses'
      ? 'Ver Despesas'
      : goTabKind === 'incomes'
      ? 'Ver Receitas'
      : 'Ver Contas';

  card.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;background:${
      isIn
        ? 'linear-gradient(135deg,#059669,#0d9488)'
        : 'linear-gradient(135deg,#e11d48,#be123c)'
    };color:#ffffff;">
      <div style="min-width:0;">
        <div style="font-size:10px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;opacity:0.88;">
          Extrato de Movimentações
        </div>
        <div style="font-size:15px;font-weight:900;margin-top:2px;">
          ${escapeHtml(kindTitle)}
        </div>
      </div>
      <button type="button" data-close-stmt style="width:32px;height:32px;border-radius:10px;border:none;background:rgba(255,255,255,0.2);color:#ffffff;font-size:16px;font-weight:900;cursor:pointer;">✕</button>
    </div>

    <div style="padding:18px 20px 22px;display:flex;flex-direction:column;gap:12px;">
      <div style="padding:14px 16px;border-radius:18px;background:${
        isIn ? '#ecfdf5' : '#fff1f2'
      };border:1px solid ${isIn ? '#a7f3d0' : '#fecdd3'};display:flex;align-items:center;justify-content:space-between;gap:10px;">
        <div style="min-width:0;">
          <div style="font-size:13.5px;font-weight:900;color:#0f172a;word-break:break-word;">
            ${escapeHtml(adj.sourceName || adj.accountName)}
          </div>
          <div style="font-size:11px;font-weight:700;color:#475569;margin-top:2px;">
            ${escapeHtml(
              [
                adj.sourceCategory,
                adj.sourceMonth ? `Mês ref.: ${formatMonthShort(adj.sourceMonth)}` : '',
                adj.realAccountName || '',
              ]
                .filter(Boolean)
                .join(' · ')
            )}
          </div>
        </div>
        <div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:16px;font-weight:900;color:${
          isIn ? '#047857' : '#be123c'
        };white-space:nowrap;">
          ${sign}${escapeHtml(formatCurrency(Math.abs(adj.amountDelta), adj.currency || 'ARS'))}
        </div>
      </div>

      <div style="font-size:11.5px;font-weight:600;color:#64748b;line-height:1.45;">
        Movimentação registrada em <strong>${escapeHtml(dateFormatted)}</strong>.${
          adj.actionType === 'deleted'
            ? ' O lançamento original foi excluído e o saldo da conta foi atualizado automaticamente.'
            : ''
        }
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:4px;">
        <button type="button" data-close-stmt style="padding:12px;border-radius:14px;border:1px solid #e2e8f0;background:#ffffff;color:#475569;font-size:12px;font-weight:800;cursor:pointer;">
          Fechar
        </button>
        <button type="button" data-goto-tab style="padding:12px;border-radius:14px;border:none;background:#059669;color:#ffffff;font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;cursor:pointer;">
          ${escapeHtml(goBtnLabel)}
        </button>
      </div>
    </div>
  `;

  card.querySelectorAll('[data-close-stmt]').forEach((b) =>
    b.addEventListener('click', closeDetailOverlay)
  );
  card.querySelector('[data-goto-tab]')?.addEventListener('click', async () => {
    closeDetailOverlay();
    if (goTabKind === 'accounts') {
      clickBottomNavAccounts();
      return;
    }
    if (adj.sourceMonth) {
      await navigateDashboardToMonth(adj.sourceMonth);
    }
    clickFinanceTab(goTabKind);
    if (adj.actionType === 'unchecked' && adj.sourceName) {
      highlightAndOpenItemByTitle(adj.sourceName);
    }
  });

  overlay.appendChild(card);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeDetailOverlay();
  });
  document.body.appendChild(overlay);
}

async function handleParsedRowClick(item: ParsedStatementRow) {
  const titleNorm = normalizeText(item.title);
  const detailNorm = normalizeText(item.detail);
  const parsedAmt = parseDisplayedAmount(item.amountText);

  if (
    item.kind === 'adjustment' ||
    item.kind === 'reversal' ||
    titleNorm.includes('ajuste de saldo') ||
    titleNorm.includes('exclusao') ||
    titleNorm.includes('estorno')
  ) {
    const matchedAdj = Array.from(adjustmentsMap.values()).find((adj) => {
      const sameAmt = Math.abs(Math.abs(adj.amountDelta) - parsedAmt) < 0.05;
      const sameDetail =
        detailNorm && normalizeText(adj.accountName).includes(detailNorm.slice(0, 24));
      return sameAmt && sameDetail;
    });
    if (matchedAdj) {
      openDeletedMovementModal(matchedAdj);
      return;
    }
    clickBottomNavAccounts();
    return;
  }

  if (item.kind === 'transfer' || titleNorm.includes('transferencia')) {
    clickBottomNavAccounts();
    return;
  }

  if (item.kind === 'saving' || titleNorm.includes('cofrinho') || titleNorm.includes('cofre')) {
    clickFinanceTab('savings');
    return;
  }

  if (item.direction === 'in') {
    const matchedIncome = Array.from(incomesMap.values()).find(
      (inc) => normalizeText(inc.name) === titleNorm
    );
    if (matchedIncome) {
      const matchedStatus = Array.from(statusMap.values()).find(
        (s) => s.itemType === 'income' && s.itemId === matchedIncome.id && s.isCompleted
      );
      const targetMonth =
        matchedStatus?.month ||
        matchedIncome.startMonth ||
        (matchedIncome.expectedDate || '').slice(0, 7) ||
        undefined;
      await navigateDashboardToMonth(targetMonth);
      clickFinanceTab('incomes');
      highlightAndOpenItemByTitle(matchedIncome.name);
      return;
    }
  }

  if (item.direction === 'out') {
    const matchedBill = Array.from(billsMap.values()).find(
      (b) => normalizeText(b.name) === titleNorm
    );
    const matchedExpense = Array.from(expensesMap.values()).find(
      (e) =>
        normalizeText(e.name) === titleNorm &&
        (parsedAmt <= 0 || Math.abs((Number(e.amount) || 0) - parsedAmt) < 0.05)
    );

    if (matchedExpense && !matchedBill) {
      const expMonth = (matchedExpense.date || matchedExpense.createdAt || '').slice(0, 7);
      await navigateDashboardToMonth(expMonth);
      clickFinanceTab('expenses');
      highlightAndOpenItemByTitle(matchedExpense.name);
      return;
    }

    if (matchedBill) {
      const matchedStatus = Array.from(statusMap.values()).find(
        (s) => s.itemType === 'bill' && s.itemId === matchedBill.id && s.isCompleted
      );
      const billMonth =
        matchedStatus?.month ||
        matchedBill.startMonth ||
        (matchedBill.dueDate || '').slice(0, 7) ||
        undefined;
      await navigateDashboardToMonth(billMonth);
      clickFinanceTab('bills');
      highlightAndOpenItemByTitle(matchedBill.name);
      return;
    }

    if (matchedExpense) {
      const expMonth = (matchedExpense.date || matchedExpense.createdAt || '').slice(0, 7);
      await navigateDashboardToMonth(expMonth);
      clickFinanceTab('expenses');
      highlightAndOpenItemByTitle(matchedExpense.name);
      return;
    }
  }
}

// ============================================================================
// BUILD DAY-GROUPED STATEMENT VIEW (SISFINZ THEME)
// ============================================================================

function parseRawStatementRow(row: HTMLElement): ParsedStatementRow | null {
  const titleEl = row.querySelector<HTMLElement>('p.font-black');
  const detailEl = row.querySelector<HTMLElement>('p.mt-0\\.5');
  const dateEl = row.querySelector<HTMLElement>('p.uppercase');
  const amountEl = row.querySelector<HTMLElement>('.font-mono-numbers');

  if (!titleEl || !amountEl) return null;

  const rawTitle = (titleEl.textContent || '').trim();
  const detail = (detailEl?.textContent || '').trim();
  const dateLabel = (dateEl?.textContent || '').trim();
  const amountText = (amountEl.textContent || '').trim();
  const dateYMD = parseLocalizedDateToYMD(dateLabel) || formatLocalDateYYYYMMDD(new Date());

  const titleNorm = normalizeText(rawTitle);
  const detailNorm = normalizeText(detail);
  const parsedAmt = parseDisplayedAmount(amountText);

  let direction: 'in' | 'out' | 'transfer' = 'out';
  if (amountText.startsWith('+')) {
    direction = 'in';
  } else if (amountText.startsWith('−') || amountText.startsWith('-')) {
    direction = 'out';
  } else {
    direction = 'transfer';
  }

  let displayTitle = rawTitle;
  let kind: ParsedStatementRow['kind'] =
    direction === 'transfer' ? 'transfer' : direction === 'in' ? 'income' : 'expense';

  if (titleNorm === 'ajuste de saldo') {
    if (detailNorm.startsWith('exclusao de fatura')) {
      displayTitle = 'Estorno • Fatura excluída';
      kind = 'reversal';
    } else if (detailNorm.startsWith('exclusao de despesa')) {
      displayTitle = 'Estorno • Despesa excluída';
      kind = 'reversal';
    } else if (detailNorm.startsWith('exclusao de receita')) {
      displayTitle = 'Estorno • Receita excluída';
      kind = 'reversal';
    } else if (detailNorm.startsWith('estorno de fatura')) {
      displayTitle = 'Estorno • Fatura desmarcada';
      kind = 'reversal';
    } else if (detailNorm.startsWith('estorno de receita')) {
      displayTitle = 'Estorno • Receita desmarcada';
      kind = 'reversal';
    } else {
      kind = 'adjustment';
    }
  } else if (titleNorm.includes('transferencia')) {
    kind = 'transfer';
  } else if (titleNorm.includes('cofrinho') || titleNorm.includes('cofre')) {
    kind = 'saving';
  }

  // Split "Categoria · Conta" cleanly for the pill + subtle secondary text
  const parts = detail
    .split(/\s*·\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  let categoryPill = parts[0] || (direction === 'in' ? 'Entrada' : direction === 'transfer' ? 'Transferência' : 'Saída');
  let accountMeta = parts.slice(1).join(' · ');

  if (kind === 'reversal') {
    // e.g. "Exclusão de fatura • Frango (nov 2026) · Efectivo"
    const cleanPart = parts[0].replace(/^(?:Exclusão|Estorno)\s+de\s+\w+\s*[•·-]\s*/i, '').trim();
    if (cleanPart) {
      displayTitle = cleanPart;
    }
    categoryPill =
      detailNorm.startsWith('exclusao') ? 'Estorno (Excluído)' : 'Estorno (Desmarcado)';
    accountMeta = parts.slice(1).join(' · ');
  }

  const timeHHMM = resolveTimeForRow(titleNorm, detailNorm, dateYMD, parsedAmt, direction);

  return {
    title: rawTitle,
    displayTitle,
    detail,
    categoryPill,
    accountMeta,
    dateLabel,
    dateYMD,
    timeHHMM,
    amountText,
    direction,
    kind,
  };
}

function renderGroupedStatementInDOM() {
  if (typeof document === 'undefined') return;

  const headings = document.querySelectorAll<HTMLHeadingElement>('h3');
  let statementSection: HTMLElement | null = null;
  for (const h of Array.from(headings)) {
    const txt = normalizeText(h.textContent || '');
    if (txt.includes('extrato de movimentacoes') || txt.includes('extracto de movimientos')) {
      statementSection = h.closest('section') as HTMLElement | null;
      break;
    }
  }
  if (!statementSection) return;

  const rawList = statementSection.querySelector<HTMLElement>(':scope > div.space-y-2');
  const existingGrouped = statementSection.querySelector<HTMLElement>(`#${GROUPED_ROOT_ID}`);

  if (!rawList) {
    if (existingGrouped) existingGrouped.remove();
    return;
  }

  const rawRows = Array.from(
    rawList.querySelectorAll<HTMLElement>(':scope > div.flex.items-center.gap-3.rounded-2xl')
  );

  if (rawRows.length === 0) {
    rawList.style.display = '';
    if (existingGrouped) existingGrouped.remove();
    return;
  }

  injectGroupedStatementStyles();

  const parsedItems: ParsedStatementRow[] = [];
  for (const row of rawRows) {
    const parsed = parseRawStatementRow(row);
    if (parsed) parsedItems.push(parsed);
  }

  const lang = detectLocaleLang();
  const sig = `${lang}|${parsedItems
    .map((p) => `${p.dateYMD}|${p.timeHHMM}|${p.displayTitle}|${p.categoryPill}|${p.amountText}`)
    .join('||')}`;

  // Hide React's flat list without mutating/reparenting its nodes
  rawList.style.display = 'none';

  let groupedRoot = existingGrouped;
  if (groupedRoot && groupedRoot.dataset.sfRenderSig === sig) {
    return;
  }

  if (!groupedRoot) {
    groupedRoot = document.createElement('div');
    groupedRoot.id = GROUPED_ROOT_ID;
    statementSection.appendChild(groupedRoot);
  }
  groupedRoot.dataset.sfRenderSig = sig;

  // Group items by Month (YYYY-MM) -> Day (YYYY-MM-DD), preserving chronological descending order
  const monthBuckets = new Map<string, Map<string, ParsedStatementRow[]>>();
  for (const item of parsedItems) {
    const monthKey = item.dateYMD.slice(0, 7);
    if (!monthBuckets.has(monthKey)) {
      monthBuckets.set(monthKey, new Map());
    }
    const dayMap = monthBuckets.get(monthKey)!;
    if (!dayMap.has(item.dateYMD)) {
      dayMap.set(item.dateYMD, []);
    }
    dayMap.get(item.dateYMD)!.push(item);
  }

  // Sort items within the same day by time descending when timestamps exist
  for (const dayMap of monthBuckets.values()) {
    for (const list of dayMap.values()) {
      list.sort((a, b) => (b.timeHHMM || '').localeCompare(a.timeHHMM || ''));
    }
  }

  groupedRoot.innerHTML = '';

  for (const [monthKey, dayMap] of monthBuckets.entries()) {
    const monthGroup = document.createElement('div');
    monthGroup.className = 'sf-stmt-month-group';

    const monthHeader = document.createElement('div');
    monthHeader.className = 'sf-stmt-month-header';
    monthHeader.innerHTML = `
      <span class="sf-stmt-month-label">${escapeHtml(formatMonthBanner(monthKey, lang))}</span>
      <span class="sf-stmt-month-line"></span>
    `;
    monthGroup.appendChild(monthHeader);

    for (const [dayYMD, dayItems] of dayMap.entries()) {
      const dayMeta = getDayColumnMeta(dayYMD, lang);
      const dayBlock = document.createElement('div');
      dayBlock.className = 'sf-stmt-day-block';

      const dayCol = document.createElement('div');
      dayCol.className = `sf-stmt-day-col${dayMeta.isToday ? ' is-today' : ''}`;
      dayCol.innerHTML = `
        <span class="sf-stmt-day-num">${escapeHtml(dayMeta.dayNum)}</span>
        <span class="sf-stmt-day-sub">${escapeHtml(dayMeta.subLabel)}</span>
      `;
      dayBlock.appendChild(dayCol);

      const itemsCol = document.createElement('div');
      itemsCol.className = 'sf-stmt-day-items';

      for (const item of dayItems) {
        const pillTone =
          item.kind === 'reversal'
            ? 'tone-reversal'
            : item.direction === 'transfer'
            ? 'tone-transfer'
            : item.direction === 'in'
            ? 'tone-in'
            : 'tone-out';

        const amountTone =
          item.direction === 'transfer'
            ? 'tone-transfer'
            : item.direction === 'in'
            ? 'tone-in'
            : 'tone-out';

        const rowEl = document.createElement('div');
        rowEl.className = 'sf-stmt-item-row';
        rowEl.setAttribute('role', 'button');
        rowEl.setAttribute('tabindex', '0');

        const metaParts: string[] = [
          `<span class="sf-stmt-pill ${pillTone}">${getKindSvgIcon(item.kind, item.direction)}<span>${escapeHtml(item.categoryPill)}</span></span>`,
        ];
        if (item.accountMeta) {
          metaParts.push(`<span class="sf-stmt-subtext">${escapeHtml(item.accountMeta)}</span>`);
        }
        if (item.timeHHMM) {
          metaParts.push(`<span class="sf-stmt-time">· ${escapeHtml(item.timeHHMM)}</span>`);
        }

        rowEl.innerHTML = `
          <div class="sf-stmt-item-left">
            <div class="sf-stmt-item-title">${escapeHtml(item.displayTitle)}</div>
            <div class="sf-stmt-item-meta">${metaParts.join('')}</div>
          </div>
          <div class="sf-stmt-item-right">
            <span class="sf-stmt-amount ${amountTone}">${escapeHtml(item.amountText)}</span>
          </div>
        `;

        rowEl.addEventListener('click', () => {
          void handleParsedRowClick(item);
        });
        rowEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            void handleParsedRowClick(item);
          }
        });

        itemsCol.appendChild(rowEl);
      }

      dayBlock.appendChild(itemsCol);
      monthGroup.appendChild(dayBlock);
    }

    groupedRoot.appendChild(monthGroup);
  }
}

function clearListeners() {
  unsubs.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore
    }
  });
  unsubs = [];
  accountsMap.clear();
  billsMap.clear();
  incomesMap.clear();
  expensesMap.clear();
  statusMap.clear();
  adjustmentsMap.clear();
  transfersMap.clear();
  seededAccounts = false;
  seededBills = false;
  seededIncomes = false;
  seededExpenses = false;
  seededStatuses = false;
}

function attachListenersForUser(uid: string) {
  clearListeners();
  currentUid = uid;

  // 1. Accounts
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'accounts'),
      (snap) => {
        accountsMap.clear();
        snap.forEach((d) => {
          const data = d.data() as any;
          accountsMap.set(d.id, {
            id: d.id,
            name: String(data.name || ''),
            currency: (data.currency || 'ARS') as CurrencyCode,
            currentBalance: Number(data.currentBalance ?? data.initialBalance ?? 0) || 0,
          });
        });
        seededAccounts = true;
      },
      () => {}
    )
  );

  // 2. Account Adjustments
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'account_adjustments'),
      (snap) => {
        adjustmentsMap.clear();
        snap.forEach((d) => {
          adjustmentsMap.set(d.id, { ...(d.data() as any), id: d.id });
        });
        renderGroupedStatementInDOM();
      },
      () => {}
    )
  );

  // 3. Transfers (for timestamps)
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'account_transfers'),
      (snap) => {
        transfersMap.clear();
        snap.forEach((d) => {
          transfersMap.set(d.id, { ...(d.data() as any), id: d.id });
        });
        renderGroupedStatementInDOM();
      },
      () => {}
    )
  );

  // 4. Monthly Status
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'monthly_status'),
      (snap) => {
        if (!seededStatuses) {
          snap.forEach((d) => {
            statusMap.set(d.id, { ...(d.data() as any), id: d.id });
          });
          seededStatuses = true;
          renderGroupedStatementInDOM();
          return;
        }

        for (const change of snap.docChanges()) {
          const id = change.doc.id;
          const prev = statusMap.get(id);
          if (change.type === 'removed') {
            statusMap.delete(id);
            if (prev && prev.isCompleted) {
              handleStatusReverted(prev, true);
            }
          } else {
            const next: CachedStatus = { ...(change.doc.data() as any), id };
            statusMap.set(id, next);
            if (change.type === 'modified' && prev?.isCompleted && !next.isCompleted) {
              handleStatusReverted(prev, false);
            }
          }
        }
        renderGroupedStatementInDOM();
      },
      () => {}
    )
  );

  // 5. Bills
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'bills'),
      (snap) => {
        if (!seededBills) {
          snap.forEach((d) => {
            billsMap.set(d.id, { ...(d.data() as any), id: d.id });
          });
          seededBills = true;
          return;
        }

        for (const change of snap.docChanges()) {
          const id = change.doc.id;
          const prev = billsMap.get(id);
          if (change.type === 'removed') {
            billsMap.delete(id);
            if (prev && seededAccounts && seededStatuses) {
              handleBillRemoved(prev);
            }
          } else {
            const next: CachedBill = { ...(change.doc.data() as any), id };
            billsMap.set(id, next);
            if (change.type === 'modified' && prev && seededAccounts && seededStatuses) {
              handleBillModified(prev, next);
            }
          }
        }
      },
      () => {}
    )
  );

  // 6. Incomes
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'incomes'),
      (snap) => {
        if (!seededIncomes) {
          snap.forEach((d) => {
            incomesMap.set(d.id, { ...(d.data() as any), id: d.id });
          });
          seededIncomes = true;
          return;
        }

        for (const change of snap.docChanges()) {
          const id = change.doc.id;
          const prev = incomesMap.get(id);
          if (change.type === 'removed') {
            incomesMap.delete(id);
            if (prev && seededAccounts && seededStatuses) {
              handleIncomeRemoved(prev);
            }
          } else {
            const next: CachedIncome = { ...(change.doc.data() as any), id };
            incomesMap.set(id, next);
            if (change.type === 'modified' && prev && seededAccounts && seededStatuses) {
              handleIncomeModified(prev, next);
            }
          }
        }
      },
      () => {}
    )
  );

  // 7. Expenses
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'expenses'),
      (snap) => {
        if (!seededExpenses) {
          snap.forEach((d) => {
            expensesMap.set(d.id, { ...(d.data() as any), id: d.id });
          });
          seededExpenses = true;
          renderGroupedStatementInDOM();
          return;
        }

        for (const change of snap.docChanges()) {
          const id = change.doc.id;
          const prev = expensesMap.get(id);
          if (change.type === 'removed') {
            expensesMap.delete(id);
            if (prev && seededAccounts) {
              handleExpenseRemoved(prev);
            }
          } else {
            expensesMap.set(id, { ...(change.doc.data() as any), id });
          }
        }
        renderGroupedStatementInDOM();
      },
      () => {}
    )
  );
}

export function initStatementActivityEnhancer() {
  if (initialized || typeof window === 'undefined' || typeof document === 'undefined') return;
  initialized = true;

  onAuthStateChanged(auth, (user) => {
    if (user?.uid) {
      if (user.uid !== currentUid) {
        attachListenersForUser(user.uid);
      }
    } else {
      currentUid = null;
      clearListeners();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDetailOverlay();
  });

  let rafId: number | null = null;
  const scheduleEnhance = () => {
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      renderGroupedStatementInDOM();
    });
  };

  const observer = new MutationObserver(scheduleEnhance);
  observer.observe(document.body, { childList: true, subtree: true });

  window.setTimeout(renderGroupedStatementInDOM, 300);
}
