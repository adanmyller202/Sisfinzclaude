import { onAuthStateChanged } from 'firebase/auth';
import { collection, doc, onSnapshot, setDoc } from 'firebase/firestore';
import { auth, db } from '../firebase/config';
import { CurrencyCode } from '../types';
import { formatCurrency } from './currency';

const DETAIL_OVERLAY_ID = 'sisfinz-statement-detail-overlay';
const BOUND_ROW_ATTR = 'data-sisfinz-stmt-bound';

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

let initialized = false;
let currentUid: string | null = null;
let unsubs: Array<() => void> = [];

const accountsMap = new Map<string, CachedAccount>();
const billsMap = new Map<string, CachedBill>();
const incomesMap = new Map<string, CachedIncome>();
const expensesMap = new Map<string, CachedExpense>();
const statusMap = new Map<string, CachedStatus>();
const adjustmentsMap = new Map<string, CachedAdjustment>();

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

function formatMonthShort(yyyyMm?: string): string {
  if (!yyyyMm || !/^\d{4}-\d{2}$/.test(yyyyMm)) return '';
  const [y, m] = yyyyMm.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, 1);
  const label = dt.toLocaleDateString('pt-BR', { month: 'short', year: 'numeric' });
  return label.replace(/\.$/, '');
}

function markEventKey(key: string): boolean {
  const now = Date.now();
  // Prune old keys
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
  // Find all completed months for this bill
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
  // Detect single-month deletion via exceptions[month].isDeleted or excludedMonths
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
  // Delay slightly so if the parent bill/income is also being deleted in the same batch,
  // the parent deletion handler records "Exclusão de ..." with the exact dedupKey first.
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

  // Handle both "1.234,56" (pt/es) and "1234.56" (en)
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

function detectCurrentDashboardMonth(): string | null {
  const candidates = document.querySelectorAll('span, h1, h2, h3, button, p');
  for (const el of Array.from(candidates)) {
    if ((el as HTMLElement).closest(`#${DETAIL_OVERLAY_ID}`)) continue;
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
    const sections = document.querySelectorAll('section, main, div');
    let bestCard: HTMLElement | null = null;

    // Look for text nodes or titles inside list cards (excluding header/nav/modals)
    const titleEls = document.querySelectorAll<HTMLElement>(
      'p.font-black, p.font-bold, h4, span.font-bold, span.font-black'
    );
    for (const el of Array.from(titleEls)) {
      if (el.closest('header, nav, [role="dialog"]')) continue;
      if (el.closest(`#${DETAIL_OVERLAY_ID}`)) continue;
      const elNorm = normalizeText(el.textContent || '');
      if (!elNorm) continue;
      if (elNorm === targetNorm || (targetNorm.length >= 4 && elNorm.includes(targetNorm))) {
        const card =
          (el.closest('.rounded-2xl, .rounded-3xl, [class*="rounded-"]') as HTMLElement | null) ||
          el;
        // Skip the tab bar or summary cards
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

    // Click the card (or its edit button if present) to open the corresponding record
    window.setTimeout(() => {
      const clickableTitle =
        bestCard!.querySelector<HTMLElement>('[role="button"], button[title*="Edit"], button[title*="Editar"]') ||
        bestCard!;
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

async function handleStatementRowClick(rowEl: HTMLElement) {
  const titleEl = rowEl.querySelector<HTMLElement>('p.font-black');
  const detailEl = rowEl.querySelector<HTMLElement>('p.mt-0\\.5');
  const amountEl = rowEl.querySelector<HTMLElement>('.font-mono-numbers');

  const titleText = (titleEl?.textContent || '').trim();
  const detailText = (detailEl?.textContent || '').trim();
  const amountText = (amountEl?.textContent || '').trim();
  const parsedAmt = parseDisplayedAmount(amountText);
  const isIn = amountText.trim().startsWith('+');
  const isOut = amountText.trim().startsWith('−') || amountText.trim().startsWith('-');
  const titleNorm = normalizeText(titleText);
  const detailNorm = normalizeText(detailText);

  // 1. Check if it's an Adjustment / Deletion / Reversal entry
  if (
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

  // 2. Transfer between accounts
  if (titleNorm.includes('transferencia')) {
    clickBottomNavAccounts();
    return;
  }

  // 3. Cofrinho / Saving
  if (titleNorm.includes('cofrinho') || titleNorm.includes('cofre')) {
    clickFinanceTab('savings');
    return;
  }

  // 4. Match Income (Entrada)
  if (isIn) {
    const matchedIncome = Array.from(incomesMap.values()).find(
      (inc) => normalizeText(inc.name) === titleNorm
    );
    if (matchedIncome) {
      const targetMonth =
        matchedIncome.startMonth ||
        (matchedIncome.expectedDate || '').slice(0, 7) ||
        undefined;
      // Check if there is a completed status for this income matching the amount
      const matchedStatus = Array.from(statusMap.values()).find(
        (s) =>
          s.itemType === 'income' &&
          s.itemId === matchedIncome.id &&
          s.isCompleted
      );
      await navigateDashboardToMonth(matchedStatus?.month || targetMonth);
      clickFinanceTab('incomes');
      highlightAndOpenItemByTitle(matchedIncome.name);
      return;
    }
  }

  // 5. Match Bill vs Expense (Saída)
  if (isOut) {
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

function enhanceStatementRowsInDOM() {
  if (typeof document === 'undefined') return;

  // Locate the "Extrato de movimentações" section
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

  const rows = statementSection.querySelectorAll<HTMLElement>(
    'div.flex.items-center.gap-3.rounded-2xl'
  );

  for (const row of Array.from(rows)) {
    // Upgrade generic "Ajuste de saldo" title to descriptive title for deletions/estornos
    const titleEl = row.querySelector<HTMLElement>('p.font-black');
    const detailEl = row.querySelector<HTMLElement>('p.mt-0\\.5');
    if (titleEl && detailEl) {
      const tNorm = normalizeText(titleEl.textContent || '');
      const dText = (detailEl.textContent || '').trim();
      const dNorm = normalizeText(dText);
      if (tNorm === 'ajuste de saldo') {
        if (dNorm.startsWith('exclusao de fatura')) {
          titleEl.textContent = 'Estorno • Fatura excluída';
        } else if (dNorm.startsWith('exclusao de despesa')) {
          titleEl.textContent = 'Estorno • Despesa excluída';
        } else if (dNorm.startsWith('exclusao de receita')) {
          titleEl.textContent = 'Estorno • Receita excluída';
        } else if (dNorm.startsWith('estorno de fatura')) {
          titleEl.textContent = 'Estorno • Fatura desmarcada';
        } else if (dNorm.startsWith('estorno de receita')) {
          titleEl.textContent = 'Estorno • Receita desmarcada';
        }
      }
    }

    if (row.getAttribute(BOUND_ROW_ATTR) === '1') continue;
    row.setAttribute(BOUND_ROW_ATTR, '1');
    row.style.cursor = 'pointer';
    row.style.transition = 'transform 160ms ease, border-color 160ms ease, background-color 160ms ease';
    row.setAttribute('role', 'button');
    row.setAttribute('tabindex', '0');

    row.addEventListener('pointerenter', () => {
      row.style.borderColor = '#6ee7b7';
    });
    row.addEventListener('pointerleave', () => {
      row.style.borderColor = '';
    });
    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement)?.closest('button, a')) return;
      void handleStatementRowClick(row);
    });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void handleStatementRowClick(row);
      }
    });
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

  // 2. Account Adjustments (for click detail modal)
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'account_adjustments'),
      (snap) => {
        adjustmentsMap.clear();
        snap.forEach((d) => {
          adjustmentsMap.set(d.id, { ...(d.data() as any), id: d.id });
        });
        enhanceStatementRowsInDOM();
      },
      () => {}
    )
  );

  // 3. Monthly Status
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'monthly_status'),
      (snap) => {
        if (!seededStatuses) {
          snap.forEach((d) => {
            statusMap.set(d.id, { ...(d.data() as any), id: d.id });
          });
          seededStatuses = true;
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
      },
      () => {}
    )
  );

  // 4. Bills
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

  // 5. Incomes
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

  // 6. Expenses
  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'expenses'),
      (snap) => {
        if (!seededExpenses) {
          snap.forEach((d) => {
            expensesMap.set(d.id, { ...(d.data() as any), id: d.id });
          });
          seededExpenses = true;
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
      enhanceStatementRowsInDOM();
    });
  };

  const observer = new MutationObserver(scheduleEnhance);
  observer.observe(document.body, { childList: true, subtree: true });

  window.setTimeout(enhanceStatementRowsInDOM, 300);
}
