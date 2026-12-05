import { onAuthStateChanged } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  runTransaction,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { auth, db } from '../firebase/config';
import { AccountItem, CurrencyCode } from '../types';
import {
  BenefitCalcType,
  LaborBenefit,
  LaborJob,
  MonthlySalaryCalculation,
  ReceivedSalaryItemEntry,
  ReceivedSalaryItemInstallment,
} from '../types/labor';
import {
  calculateMonthSalary,
  formatLocalDateYYYYMMDD,
  getEffectiveSalarySnapshot,
  getMonthReceivedItemsMap,
} from './laborCalculations';
import { formatCurrency } from './currency';
import { getCurrentMonthStr, shiftMonthStr } from './finance';

const LOCAL_JOBS_PREFIX = 'sisfinz_labor_jobs_v1_';
const PARTIAL_STORE_KEY = 'sisfinz_partial_income_state_v1';
const BADGE_CLASS = 'sisfinz-salary-breakdown-chip';
const PARTIAL_BADGE_CLASS = 'sisfinz-partial-income-badge';
const TOTAL_BADGE_CLASS = 'sisfinz-partial-total-badge';
const OVERLAY_ID = 'sisfinz-salary-breakdown-overlay';
const EDITOR_OVERLAY_ID = 'sisfinz-salary-editor-overlay';

const TRASH_ICON_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>`;
const EDIT_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
const CHECK_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1, janeiro: 1, enero: 1, january: 1,
  fev: 2, fevereiro: 2, feb: 2, febrero: 2, february: 2,
  mar: 3, marco: 3, março: 3, marzo: 3, march: 3,
  abr: 4, abril: 4, apr: 4, april: 4,
  mai: 5, maio: 5, may: 5, mayo: 5,
  jun: 6, junho: 6, junio: 6, june: 6,
  jul: 7, julho: 7, julio: 7, july: 7,
  ago: 8, agosto: 8, aug: 8, august: 8,
  set: 9, setembro: 9, sep: 9, septiembre: 9, september: 9,
  out: 10, outubro: 10, oct: 10, octubre: 10, october: 10,
  nov: 11, novembro: 11, noviembre: 11, november: 11,
  dez: 12, dezembro: 12, dic: 12, diciembre: 12, dec: 12, december: 12,
};

interface LiveIncomeDoc {
  id: string;
  name?: string;
  amount?: number;
  currency?: CurrencyCode;
  recurrence?: string;
  expectedDate?: string;
  startMonth?: string;
  accountId?: string;
  laborJobId?: string;
  parentSalaryIncomeId?: string;
  parentIncomeId?: string;
  salaryItemId?: string;
  salaryRefMonth?: string;
  isPartialReceiptRecord?: boolean;
  createdAt?: string;
  updatedAt?: string;
  exceptions?: Record<string, { amount?: number; notes?: string; isDeleted?: boolean }>;
  partialPending?: Record<
    string,
    {
      originalAmount: number;
      receivedSoFar: number;
      remainingAmount: number;
      updatedAt?: string;
    } | null
  >;
}

interface LiveStatusDoc {
  id: string;
  itemId?: string;
  itemType?: 'bill' | 'income';
  month?: string;
  isCompleted?: boolean;
  amount?: number;
  paidDate?: string;
}

let ghostClickBlockUntil = 0;
let liveUid: string | null = null;
let liveJobs: LaborJob[] = [];
let liveAccounts: AccountItem[] = [];
let liveIncomesMap = new Map<string, LiveIncomeDoc>();
let liveStatusesMap = new Map<string, LiveStatusDoc>();
let incomesLoadedOnce = false;
let jobsLoadedOnce = false;
let unsubJobs: (() => void) | null = null;
let unsubIncomes: (() => void) | null = null;
let unsubAccounts: (() => void) | null = null;
let unsubStatuses: (() => void) | null = null;
let activeOverlayRefresh: (() => void) | null = null;
let isReconciling = false;
let isBatchWriting = false;

const recentlyCreatedIncomeIds = new Map<string, number>();

function markRecentlyCreated(id: string) {
  recentlyCreatedIncomeIds.set(id, Date.now());
}

function isProtectedFreshId(id: string): boolean {
  const ts = recentlyCreatedIncomeIds.get(id);
  if (!ts) return false;
  if (Date.now() - ts > 15000) {
    recentlyCreatedIncomeIds.delete(id);
    return false;
  }
  return true;
}

function armGhostClickShield(ms = 420) {
  ghostClickBlockUntil = Date.now() + ms;
}

function dismissAccidentalUnderlyingTransactionModal() {
  if (typeof document === 'undefined') return;
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]');
  for (const dlg of Array.from(dialogs)) {
    if (
      dlg.id === OVERLAY_ID ||
      dlg.id === EDITOR_OVERLAY_ID ||
      dlg.id === 'sisfinz-partial-receipt-overlay' ||
      dlg.id === 'sisfinz-salary-advance-receipt-overlay'
    ) {
      continue;
    }
    const closeBtn = dlg.querySelector<HTMLButtonElement>('button[aria-label="Fechar"]');
    if (closeBtn) {
      closeBtn.click();
    }
  }
}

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

function normalizeStr(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function formatMonthLabel(yyyyMm: string): string {
  if (!yyyyMm || !/^\d{4}-\d{2}$/.test(yyyyMm)) return yyyyMm;
  const [y, m] = yyyyMm.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, 1);
  return dt.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
}

function formatShortDateBR(yyyyMmDd: string): string {
  if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return yyyyMmDd;
  const [, m, d] = yyyyMmDd.split('-');
  return `${d}/${m}`;
}

function loadCachedLaborJobs(): LaborJob[] {
  if (liveJobs.length > 0) return liveJobs;
  if (typeof window === 'undefined') return [];
  try {
    const uid = liveUid || auth.currentUser?.uid;
    if (uid) {
      const raw = localStorage.getItem(`${LOCAL_JOBS_PREFIX}${uid}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    }
    let best: LaborJob[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LOCAL_JOBS_PREFIX)) {
        const parsed = JSON.parse(localStorage.getItem(k) || '[]');
        if (Array.isArray(parsed) && parsed.length > best.length) {
          best = parsed;
        }
      }
    }
    return best;
  } catch {
    return [];
  }
}

function saveCachedLaborJobs(jobs: LaborJob[]) {
  liveJobs = jobs;
  const uid = liveUid || auth.currentUser?.uid;
  if (!uid) return;
  try {
    localStorage.setItem(`${LOCAL_JOBS_PREFIX}${uid}`, JSON.stringify(jobs));
  } catch {
    // ignore
  }
}

function loadCachedAccounts(): AccountItem[] {
  if (liveAccounts.length > 0) return liveAccounts;
  const uid = liveUid || auth.currentUser?.uid;
  try {
    const raw =
      (uid ? localStorage.getItem(`mc_acc_${uid}_accounts`) : null) ||
      localStorage.getItem('mc_acc_last_accounts');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((a: AccountItem) => a && a.isActive !== false);
      }
    }
  } catch {
    // ignore
  }
  return [];
}

function normalizeInstallments(entry?: ReceivedSalaryItemEntry): ReceivedSalaryItemInstallment[] {
  if (!entry) return [];
  if (Array.isArray(entry.installments) && entry.installments.length > 0) {
    return entry.installments;
  }
  if (entry.amount > 0 && entry.linkedIncomeId) {
    return [
      {
        id: 'inst_1',
        linkedIncomeId: entry.linkedIncomeId,
        amount: entry.amount,
        creditNow: entry.creditNow,
        depositDate: entry.depositDate,
        accountId: entry.accountId,
        accountName: entry.accountName,
        receivedAt: entry.receivedAt,
      },
    ];
  }
  return [];
}

function resolveMainSalaryIncomeId(job: LaborJob): string {
  const defaultId = job.linkedSalaryIncomeId || `inc_salary_${job.id}`;
  if (liveIncomesMap.has(defaultId)) return defaultId;

  const normCompany = normalizeStr(job.companyName);
  const targetName = normalizeStr(`Salário • ${job.companyName}`);
  for (const inc of liveIncomesMap.values()) {
    if (inc.id.startsWith('inc_salary_') && inc.laborJobId === job.id) {
      return inc.id;
    }
    const normIncName = normalizeStr(inc.name || '');
    if (normIncName === targetName) {
      return inc.id;
    }
    if (
      normCompany &&
      normIncName.startsWith('salario') &&
      !normIncName.startsWith('salario basico') &&
      normIncName.includes(normCompany)
    ) {
      return inc.id;
    }
  }
  return defaultId;
}

function getDirectPartialReceiptsTotal(mainSalaryId: string, targetMonth: string): number {
  let sum = 0;
  for (const inc of liveIncomesMap.values()) {
    if (
      (inc.isPartialReceiptRecord || inc.id.startsWith('inc_partial_')) &&
      inc.parentIncomeId === mainSalaryId &&
      (inc.startMonth || (inc.expectedDate || '').slice(0, 7)) === targetMonth
    ) {
      sum += Number(inc.amount) || 0;
    }
  }
  return Math.max(0, Math.round(sum * 100) / 100);
}

/**
 * Computes the TRUE receivable amount for Salário Básico after applying all active deductions
 * (such as Antecipação / Adelanto -180.000 and payroll deduction %).
 */
function computeSalaryReceivableAmounts(calc: MonthlySalaryCalculation) {
  const enabledItems = calc.benefits.filter((b) => b.enabled);
  const additions = enabledItems.filter((b) => !b.isDeduction && b.calculatedAmount > 0);
  const deductions = enabledItems.filter((b) => Boolean(b.isDeduction) && b.calculatedAmount > 0);

  const benefitDeductionsTotal =
    Math.round(deductions.reduce((sum, d) => sum + (Number(d.calculatedAmount) || 0), 0) * 100) /
    100;
  const totalDeductions =
    Math.round((benefitDeductionsTotal + (Number(calc.deductionAmount) || 0)) * 100) / 100;

  const netBaseReceivable = Math.max(
    0,
    Math.round((calc.baseSalary - totalDeductions) * 100) / 100
  );

  return {
    additions,
    deductions,
    benefitDeductionsTotal,
    totalDeductions,
    netBaseReceivable,
  };
}

function savePartialIndicatorLocally(params: {
  incomeId: string;
  incomeName: string;
  month: string;
  originalAmount: number;
  receivedSoFar: number;
  remainingAmount: number;
  currency: CurrencyCode;
}) {
  try {
    const raw = localStorage.getItem(PARTIAL_STORE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    const key = `${params.month}::${params.incomeId}`;
    if (params.receivedSoFar > 0 && params.remainingAmount > 0) {
      map[key] = {
        incomeId: params.incomeId,
        incomeName: params.incomeName,
        month: params.month,
        originalAmount: params.originalAmount,
        receivedSoFar: params.receivedSoFar,
        remainingAmount: params.remainingAmount,
        installmentCount: 1,
        currency: params.currency,
        updatedAt: new Date().toISOString(),
      };
    } else {
      delete map[key];
    }
    localStorage.setItem(PARTIAL_STORE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

/**
 * Safely persists both the LaborJob (using targeted `updateDoc` for `receivedItems` so deleted keys
 * are cleanly removed without violating any Firestore rules on other fields) AND the main salary
 * income in `users/{uid}/incomes/{incomeId}` (in independent try/catch blocks so a job write error
 * can NEVER block the Receitas / Previsão update!).
 */
async function persistUpdatedJobAndSyncIncome(params: {
  updatedJob: LaborJob;
  targetMonth: string;
  scope: 'single' | 'future';
  syncWithFinance: boolean;
}): Promise<LaborJob> {
  const { updatedJob, targetMonth, scope, syncWithFinance } = params;
  const uid = liveUid || auth.currentUser?.uid;
  const now = new Date().toISOString();
  const stamped: LaborJob = { ...updatedJob, updatedAt: now };

  const cached = loadCachedLaborJobs();
  const nextList = cached.some((j) => j.id === stamped.id)
    ? cached.map((j) => (j.id === stamped.id ? stamped : j))
    : [...cached, stamped];
  saveCachedLaborJobs(nextList);

  if (!uid) return stamped;

  // 1. Persist LaborJob cleanly (never letting a failure here block the Receitas sync below!)
  const jobRef = doc(db, 'users', uid, 'labor_jobs', stamped.id);
  try {
    if (scope === 'single') {
      const monthOv = stamped.monthOverrides?.[targetMonth] || {};
      await updateDoc(
        jobRef,
        sanitizePayload({
          [`monthOverrides.${targetMonth}`]: monthOv,
          updatedAt: now,
        })
      );
    } else {
      await setDoc(
        jobRef,
        sanitizePayload({
          ...stamped,
          userId: uid,
        }),
        { merge: true }
      );
      const monthOv = stamped.monthOverrides?.[targetMonth] || {};
      await updateDoc(
        jobRef,
        sanitizePayload({
          [`monthOverrides.${targetMonth}.receivedItems`]: monthOv.receivedItems || {},
          updatedAt: now,
        })
      ).catch(() => {});
    }
  } catch {
    try {
      await setDoc(
        jobRef,
        sanitizePayload({
          ...stamped,
          userId: uid,
        }),
        { merge: true }
      );
    } catch (err2) {
      console.warn('[SalaryBreakdown] Could not persist LaborJob:', err2);
    }
  }

  // 2. Always sync main salary income in Receitas so Por Cobrar & Previsão stay 100% accurate
  const calc = calculateMonthSalary(stamped, targetMonth);
  if (syncWithFinance && calc.netTotal >= 0) {
    try {
      const incomeId = resolveMainSalaryIncomeId(stamped);
      const existingMainDoc = liveIncomesMap.get(incomeId);
      const extraPartials = getDirectPartialReceiptsTotal(incomeId, targetMonth);
      const totalReceivedSoFar =
        Math.round((calc.separatelyReceivedTotal + extraPartials) * 100) / 100;
      const effectiveRemaining = Math.max(
        0,
        Math.round((calc.netTotal - totalReceivedSoFar) * 100) / 100
      );

      const activeBenefits = calc.benefits.filter((b) => b.enabled);
      const lines: string[] = [
        `Salário Básico: ${formatCurrency(calc.baseSalary, stamped.currency)}`,
      ];
      for (const b of activeBenefits) {
        const pct = b.type === 'percent' ? ` (${b.rawValue}%)` : '';
        const sign = b.isDeduction ? '-' : '+';
        lines.push(`${b.name}${pct}: ${sign}${formatCurrency(b.calculatedAmount, stamped.currency)}`);
      }
      if (calc.extraAmount > 0) {
        lines.push(`Extras do mês: +${formatCurrency(calc.extraAmount, stamped.currency)}`);
      }
      if (totalReceivedSoFar > 0) {
        lines.push(
          `Já recebido separadamente: -${formatCurrency(totalReceivedSoFar, stamped.currency)}`
        );
      }

      const compositionNotes = `${stamped.role} • ${lines.join(' | ')}`;
      const breakdown = {
        jobId: stamped.id,
        companyName: stamped.companyName,
        role: stamped.role,
        currency: stamped.currency,
        month: targetMonth,
        baseSalary: calc.baseSalary,
        benefits: activeBenefits.map((b) => ({
          id: b.id,
          name: b.name,
          type: b.type,
          rawValue: b.rawValue,
          calculatedAmount: b.calculatedAmount,
          isDeduction: Boolean(b.isDeduction),
        })),
        extraAmount: calc.extraAmount,
        netTotal: calc.netTotal,
        separatelyReceivedTotal: totalReceivedSoFar,
        remainingToReceive: effectiveRemaining,
      };

      const expectedDate = `${targetMonth}-05`;
      const incomeRef = doc(db, 'users', uid, 'incomes', incomeId);
      const partialObj =
        totalReceivedSoFar > 0 && effectiveRemaining > 0
          ? {
              originalAmount: calc.netTotal,
              receivedSoFar: totalReceivedSoFar,
              remainingAmount: effectiveRemaining,
              updatedAt: now,
            }
          : null;

      const isOneOffMain = existingMainDoc?.recurrence === 'none';

      if (scope === 'single') {
        await setDoc(
          incomeRef,
          sanitizePayload({
            id: incomeId,
            userId: uid,
            laborJobId: stamped.id,
            name: existingMainDoc?.name || `Salário • ${stamped.companyName}`,
            ...(isOneOffMain ? { amount: effectiveRemaining } : {}),
            category: 'Salário',
            expectedDay: 5,
            expectedDate: existingMainDoc?.expectedDate || expectedDate,
            recurrence: existingMainDoc?.recurrence || 'monthly',
            accountId: existingMainDoc?.accountId || stamped.defaultAccountId || undefined,
            exceptions: {
              [targetMonth]: { amount: effectiveRemaining, notes: compositionNotes },
            },
            partialPending: {
              [targetMonth]: partialObj,
            },
            salaryBreakdowns: {
              [targetMonth]: breakdown,
            },
            updatedAt: now,
          }),
          { merge: true }
        );
      } else {
        await setDoc(
          incomeRef,
          sanitizePayload({
            id: incomeId,
            userId: uid,
            laborJobId: stamped.id,
            name: existingMainDoc?.name || `Salário • ${stamped.companyName}`,
            amount: isOneOffMain ? effectiveRemaining : calc.netTotal,
            currency: stamped.currency,
            category: 'Salário',
            expectedDay: 5,
            expectedDate: existingMainDoc?.expectedDate || expectedDate,
            startMonth: existingMainDoc?.startMonth || targetMonth,
            recurrence: existingMainDoc?.recurrence || 'monthly',
            accountId: existingMainDoc?.accountId || stamped.defaultAccountId || undefined,
            notes: compositionNotes,
            exceptions: {
              [targetMonth]: { amount: effectiveRemaining, notes: compositionNotes },
            },
            partialPending: {
              [targetMonth]: partialObj,
            },
            salaryBreakdown: breakdown,
            salaryBreakdowns: {
              [targetMonth]: breakdown,
            },
            updatedAt: now,
          }),
          { merge: true }
        );
      }

      const statusId = `income_${incomeId}_${targetMonth}`;
      const statusRef = doc(db, 'users', uid, 'monthly_status', statusId);
      if (totalReceivedSoFar > 0 && effectiveRemaining <= 0) {
        await setDoc(
          statusRef,
          sanitizePayload({
            id: statusId,
            userId: uid,
            month: targetMonth,
            itemId: incomeId,
            itemType: 'income',
            isCompleted: true,
            status: 'received',
            completedAt: now,
            amount: 0,
          }),
          { merge: true }
        );
      } else if (effectiveRemaining > 0) {
        const statusSnap = await getDoc(statusRef).catch(() => null);
        if (
          statusSnap?.exists() &&
          statusSnap.data()?.isCompleted &&
          Number(statusSnap.data()?.amount ?? -1) === 0
        ) {
          await deleteDoc(statusRef).catch(() => {});
        }
      }

      savePartialIndicatorLocally({
        incomeId,
        incomeName: existingMainDoc?.name || `Salário • ${stamped.companyName}`,
        month: targetMonth,
        originalAmount: calc.netTotal,
        receivedSoFar: totalReceivedSoFar,
        remainingAmount: effectiveRemaining,
        currency: stamped.currency,
      });

      try {
        window.dispatchEvent(new Event('storage'));
      } catch {
        // ignore
      }
    } catch (err) {
      console.warn('[SalaryBreakdown] Could not sync main salary income:', err);
    }
  }

  return stamped;
}

/**
 * Resolves a separated salary item's logical `itemId` inside a LaborJob's salary composition
 * (even for legacy items created before explicit `salaryItemId` metadata was stored).
 */
function resolveItemIdForSeparatedIncome(
  inc: LiveIncomeDoc,
  job: LaborJob,
  refMonth: string,
  idMatch: RegExpMatchArray | null
): string {
  if (inc.salaryItemId) return inc.salaryItemId;
  if (idMatch && idMatch[3]) return idMatch[3];

  const cleanName = normalizeStr(
    (inc.name || '')
      .split(/\s*[•·]\s*/)[0]
      .replace(/\s*\(Parcial(?:\s*\d+)?\)\s*$/i, '')
  );

  if (cleanName === 'salario basico') return '__base__';
  if (cleanName.includes('extras') || cleanName.includes('bonus do mes')) return '__extra__';

  const calc = calculateMonthSalary(job, refMonth);
  const matchedBenefit = calc.benefits.find((b) => normalizeStr(b.name) === cleanName);
  if (matchedBenefit) return matchedBenefit.id;

  return `legacy_${cleanName.replace(/[^a-z0-9]+/g, '_') || inc.id}`;
}

/**
 * Bidirectional source-of-truth reconciliation between live `users/{uid}/incomes`
 * and `job.monthOverrides[month].receivedItems` + main salary income (`Salário • Empresa`).
 */
async function reconcileSalaryItemsWithLiveIncomes() {
  if (isReconciling || isBatchWriting || !jobsLoadedOnce || !incomesLoadedOnce) return;
  const uid = liveUid || auth.currentUser?.uid;
  if (!uid || !liveJobs.length) return;

  isReconciling = true;
  try {
    const accounts = loadCachedAccounts();

    for (const job of liveJobs) {
      const mainSalaryId = resolveMainSalaryIncomeId(job);
      const mainSalaryDoc = liveIncomesMap.get(mainSalaryId);
      const normCompany = normalizeStr(job.companyName);

      const liveByMonth = new Map<string, Map<string, LiveIncomeDoc[]>>();

      for (const inc of liveIncomesMap.values()) {
        if (inc.id === mainSalaryId) continue;
        if (inc.id.startsWith('inc_salary_') || inc.id.startsWith('inc_advance_')) continue;
        if (inc.isPartialReceiptRecord || inc.id.startsWith('inc_partial_')) continue;

        const normName = normalizeStr(inc.name || '');
        if (
          normName.startsWith('propina') ||
          normName.includes('antecipacao') ||
          normName.includes('adelanto') ||
          normName.includes('adiantamento')
        ) {
          continue;
        }
        if (normName === normalizeStr(`Salário • ${job.companyName}`)) continue;

        const idMatch = inc.id.match(
          /^inc_salitem_(.+?)_(\d{4}-\d{2})_(.+?)(?:_p[a-zA-Z0-9_]+)?$/
        );
        const endsWithCompany = Boolean(
          normCompany &&
            (normName.endsWith(`• ${normCompany}`) ||
              normName.endsWith(`· ${normCompany}`) ||
              normName.includes(`• ${normCompany}`))
        );

        const belongsToJob =
          inc.laborJobId === job.id ||
          inc.parentSalaryIncomeId === mainSalaryId ||
          (idMatch && idMatch[1] === job.id) ||
          endsWithCompany;

        if (!belongsToJob) continue;

        const depositMonth =
          inc.startMonth || (inc.expectedDate || '').slice(0, 7) || '';
        let refMonth =
          inc.salaryRefMonth ||
          (idMatch ? idMatch[2] : '') ||
          depositMonth;

        if (
          depositMonth &&
          /^\d{4}-\d{2}$/.test(depositMonth) &&
          refMonth &&
          refMonth !== depositMonth
        ) {
          const refMainCompleted = Boolean(
            liveStatusesMap.get(`income_${mainSalaryId}_${refMonth}`)?.isCompleted
          );
          const depMainCompleted = Boolean(
            liveStatusesMap.get(`income_${mainSalaryId}_${depositMonth}`)?.isCompleted
          );
          if (refMainCompleted && !depMainCompleted) {
            refMonth = depositMonth;
          }
        }

        if (!refMonth || !/^\d{4}-\d{2}$/.test(refMonth)) continue;

        const itemId = resolveItemIdForSeparatedIncome(inc, job, refMonth, idMatch);
        if (!itemId) continue;

        if (!liveByMonth.has(refMonth)) liveByMonth.set(refMonth, new Map());
        const itemMap = liveByMonth.get(refMonth)!;
        if (!itemMap.has(itemId)) itemMap.set(itemId, []);
        itemMap.get(itemId)!.push(inc);
      }

      const candidateMonths = new Set<string>();
      for (const mKey of Object.keys(job.monthOverrides || {})) {
        const rm = job.monthOverrides?.[mKey]?.receivedItems;
        if (rm && Object.keys(rm).length > 0) candidateMonths.add(mKey);
      }
      for (const mKey of liveByMonth.keys()) {
        candidateMonths.add(mKey);
      }

      if (candidateMonths.size === 0) continue;

      const clonedJob: LaborJob = JSON.parse(JSON.stringify(job));
      const monthsNeedingSync = new Set<string>();

      for (const mKey of candidateMonths) {
        const existingRecMap = getMonthReceivedItemsMap(clonedJob, mKey);
        const liveItemsForMonth = liveByMonth.get(mKey) || new Map<string, LiveIncomeDoc[]>();

        const allItemIds = new Set<string>([
          ...Object.keys(existingRecMap),
          ...liveItemsForMonth.keys(),
        ]);

        const nextRecMap: Record<string, ReceivedSalaryItemEntry> = {};
        let monthRecChanged = false;

        for (const itemId of allItemIds) {
          const existingEntry = existingRecMap[itemId];
          const existingInsts = normalizeInstallments(existingEntry);
          const liveDocs = liveItemsForMonth.get(itemId) || [];

          const instByIncomeId = new Map<string, ReceivedSalaryItemInstallment>();

          for (const inst of existingInsts) {
            if (inst.linkedIncomeId && isProtectedFreshId(inst.linkedIncomeId)) {
              instByIncomeId.set(inst.linkedIncomeId, inst);
            }
          }

          for (const docInc of liveDocs) {
            const prevInst = existingInsts.find((x) => x.linkedIncomeId === docInc.id);
            const depMonth =
              docInc.startMonth || (docInc.expectedDate || '').slice(0, 7) || mKey;
            const statusDoc = liveStatusesMap.get(`income_${docInc.id}_${depMonth}`);
            const isCredited =
              statusDoc !== undefined
                ? Boolean(statusDoc.isCompleted)
                : prevInst?.creditNow ?? true;
            const accName =
              prevInst?.accountName ||
              accounts.find((a) => a.id === docInc.accountId)?.name ||
              undefined;

            instByIncomeId.set(docInc.id, {
              id: prevInst?.id || `inst_${docInc.id}`,
              linkedIncomeId: docInc.id,
              amount: Math.round((Number(docInc.amount) || 0) * 100) / 100,
              creditNow: isCredited,
              depositDate:
                docInc.expectedDate || prevInst?.depositDate || `${depMonth}-05`,
              accountId: docInc.accountId || prevInst?.accountId,
              accountName: accName,
              receivedAt:
                prevInst?.receivedAt || docInc.createdAt || new Date().toISOString(),
            });
          }

          const finalInsts = Array.from(instByIncomeId.values()).filter(
            (i) => i.amount > 0
          );

          if (finalInsts.length === 0) {
            if (existingEntry) monthRecChanged = true;
            continue;
          }

          const sumAmt =
            Math.round(finalInsts.reduce((s, i) => s + i.amount, 0) * 100) / 100;
          const latest = finalInsts[finalInsts.length - 1];
          const cleanNameFromDoc = (liveDocs[0]?.name || '')
            .split(/\s*[•·]\s*/)[0]
            .replace(/\s*\(Parcial(?:\s*\d+)?\)\s*$/i, '')
            .trim();
          const resolvedName =
            existingEntry?.itemName ||
            cleanNameFromDoc ||
            (itemId === '__base__'
              ? 'Salário Básico'
              : itemId === '__extra__'
              ? 'Extras / Bônus do mês'
              : 'Item do Salário');

          nextRecMap[itemId] = {
            itemId,
            itemName: resolvedName,
            amount: sumAmt,
            linkedIncomeId: latest.linkedIncomeId,
            creditNow: latest.creditNow,
            depositDate: latest.depositDate,
            accountId: latest.accountId,
            accountName: latest.accountName,
            receivedAt: latest.receivedAt,
            installments: finalInsts,
          };

          if (
            !existingEntry ||
            Math.abs((Number(existingEntry.amount) || 0) - sumAmt) >= 0.01 ||
            existingInsts.length !== finalInsts.length
          ) {
            monthRecChanged = true;
          }
        }

        if (monthRecChanged) {
          clonedJob.monthOverrides = {
            ...(clonedJob.monthOverrides || {}),
            [mKey]: {
              ...(clonedJob.monthOverrides?.[mKey] || {}),
              receivedItems: nextRecMap,
            },
          };
          monthsNeedingSync.add(mKey);
        }

        const calcCheck = calculateMonthSalary(clonedJob, mKey);
        const extraPartials = getDirectPartialReceiptsTotal(mainSalaryId, mKey);
        const expectedTotalReceived =
          Math.round((calcCheck.separatelyReceivedTotal + extraPartials) * 100) / 100;
        const expectedRemaining = Math.max(
          0,
          Math.round((calcCheck.netTotal - expectedTotalReceived) * 100) / 100
        );

        if (mainSalaryDoc) {
          const currentMainAmt =
            mainSalaryDoc.exceptions?.[mKey]?.amount !== undefined
              ? Number(mainSalaryDoc.exceptions[mKey].amount)
              : Number(mainSalaryDoc.amount) || 0;
          const currentPartialRec = Number(
            mainSalaryDoc.partialPending?.[mKey]?.receivedSoFar ?? 0
          );

          if (
            Math.abs(currentMainAmt - expectedRemaining) >= 0.01 ||
            (expectedTotalReceived > 0 &&
              expectedRemaining > 0 &&
              Math.abs(currentPartialRec - expectedTotalReceived) >= 0.01)
          ) {
            monthsNeedingSync.add(mKey);
          }
        }
      }

      if (monthsNeedingSync.size > 0) {
        for (const mKey of monthsNeedingSync) {
          await persistUpdatedJobAndSyncIncome({
            updatedJob: clonedJob,
            targetMonth: mKey,
            scope: 'single',
            syncWithFinance: true,
          });
        }
      }
    }
  } catch (err) {
    console.warn('[SalaryBreakdown] Reconciliation error:', err);
  } finally {
    isReconciling = false;
    activeOverlayRefresh?.();
    decoratePartialTotalBadges();
  }
}

interface BatchReceiveItemPayload {
  itemId: string;
  itemName: string;
  fullItemAmount: number;
  amountToReceive: number;
}

/**
 * Batch-receive all checked salary composition items in ONE atomic operation.
 */
async function batchMarkCompositionItemsReceived(params: {
  job: LaborJob;
  salaryMonth: string;
  items: BatchReceiveItemPayload[];
  creditNow: boolean;
  depositDate: string;
  accountId?: string;
}): Promise<LaborJob> {
  const { job, salaryMonth, items, creditNow, depositDate, accountId } = params;
  const uid = liveUid || auth.currentUser?.uid;
  const now = new Date().toISOString();
  const safeDate =
    depositDate && /^\d{4}-\d{2}-\d{2}$/.test(depositDate)
      ? depositDate
      : formatLocalDateYYYYMMDD(new Date());
  const depositMonth = safeDate.slice(0, 7);
  const depositDay = Math.max(1, Math.min(31, Number(safeDate.slice(8, 10)) || 1));
  const accounts = loadCachedAccounts();
  const selectedAcc = accounts.find((a) => a.id === accountId) || accounts[0];
  const effectiveCurrency = (selectedAcc?.currency || job.currency) as CurrencyCode;
  const mainSalaryId = resolveMainSalaryIncomeId(job);

  const validItems = items.filter((it) => Number(it.amountToReceive) > 0);
  if (validItems.length === 0) return job;

  const prevMonthOv = job.monthOverrides?.[salaryMonth] || {};
  const nextReceivedMap: Record<string, ReceivedSalaryItemEntry> = {
    ...getMonthReceivedItemsMap(job, salaryMonth),
  };

  interface PlannedWrite {
    item: BatchReceiveItemPayload;
    linkedIncomeId: string;
    installmentIdx: number;
    isItemPartial: boolean;
    nextCumulative: number;
    prevInstallments: ReceivedSalaryItemInstallment[];
  }

  const planned: PlannedWrite[] = validItems.map((item) => {
    const prevEntry = nextReceivedMap[item.itemId];
    const prevInstallments = normalizeInstallments(prevEntry);
    const prevCumulative = prevInstallments.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    const nextCumulative = Math.round((prevCumulative + item.amountToReceive) * 100) / 100;
    const isItemPartial =
      nextCumulative + 0.01 < item.fullItemAmount || prevInstallments.length > 0;
    const installmentIdx = prevInstallments.length + 1;
    const safeItemSlug = item.itemId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const uniqueSuffix = `${installmentIdx}_${Date.now().toString(36).slice(-4)}`;
    const linkedIncomeId = `inc_salitem_${job.id}_${salaryMonth}_${safeItemSlug}_p${uniqueSuffix}`;

    return {
      item,
      linkedIncomeId,
      installmentIdx,
      isItemPartial,
      nextCumulative,
      prevInstallments,
    };
  });

  const totalBatchAmount =
    Math.round(planned.reduce((sum, p) => sum + p.item.amountToReceive, 0) * 100) / 100;

  isBatchWriting = true;
  try {
    for (const p of planned) {
      markRecentlyCreated(p.linkedIncomeId);
    }

    if (uid && totalBatchAmount > 0) {
      const accountRef =
        creditNow && selectedAcc ? doc(db, 'users', uid, 'accounts', selectedAcc.id) : null;
      const monthRefLabel = formatMonthLabel(salaryMonth);

      await runTransaction(db, async (transaction) => {
        let nextBal: number | null = null;
        if (accountRef && selectedAcc) {
          const accSnap = await transaction.get(accountRef);
          if (accSnap.exists()) {
            const data = accSnap.data();
            const cur = Number(data.currentBalance ?? data.initialBalance ?? 0);
            nextBal = Math.round((cur + totalBatchAmount) * 100) / 100;
          }
        }

        for (const p of planned) {
          const incomeRef = doc(db, 'users', uid, 'incomes', p.linkedIncomeId);
          const statusId = `income_${p.linkedIncomeId}_${depositMonth}`;
          const statusRef = doc(db, 'users', uid, 'monthly_status', statusId);

          const itemTitle = p.isItemPartial
            ? `${p.item.itemName} (Parcial ${p.installmentIdx}) • ${job.companyName}`
            : `${p.item.itemName} • ${job.companyName}`;
          const itemRestante = Math.max(
            0,
            Math.round((p.item.fullItemAmount - p.nextCumulative) * 100) / 100
          );
          const itemNotes = p.isItemPartial
            ? `Recebimento parcial (${p.installmentIdx}ª parte) de ${p.item.itemName} (${monthRefLabel}) • Resta deste item: ${formatCurrency(
                itemRestante,
                effectiveCurrency
              )}`
            : `Item da composição salarial (${monthRefLabel}) recebido separadamente`;

          const incDocPayload = sanitizePayload({
            id: p.linkedIncomeId,
            userId: uid,
            laborJobId: job.id,
            parentSalaryIncomeId: mainSalaryId,
            salaryItemId: p.item.itemId,
            salaryRefMonth: salaryMonth,
            name: itemTitle,
            amount: p.item.amountToReceive,
            currency: effectiveCurrency,
            category: 'Salário',
            expectedDay: depositDay,
            expectedDate: safeDate,
            startMonth: depositMonth,
            recurrence: 'none',
            accountId: selectedAcc?.id || undefined,
            notes: itemNotes,
            createdAt: now,
            updatedAt: now,
          });

          transaction.set(incomeRef, incDocPayload);

          transaction.set(
            statusRef,
            sanitizePayload({
              id: statusId,
              userId: uid,
              itemId: p.linkedIncomeId,
              itemType: 'income',
              month: depositMonth,
              status: creditNow ? 'received' : 'pending',
              isCompleted: creditNow,
              ...(creditNow ? { completedAt: now, paidDate: safeDate } : {}),
              accountId: selectedAcc?.id || undefined,
              amount: p.item.amountToReceive,
              expectedDate: safeDate,
              updatedAt: now,
            }),
            { merge: true }
          );

          liveIncomesMap.set(p.linkedIncomeId, incDocPayload as LiveIncomeDoc);
        }

        if (accountRef && nextBal !== null) {
          transaction.update(accountRef, {
            currentBalance: nextBal,
            updatedAt: now,
          });
        }
      });

      if (creditNow && selectedAcc) {
        try {
          const updatedAccs = accounts.map((a) =>
            a.id === selectedAcc.id
              ? {
                  ...a,
                  currentBalance:
                    Math.round(
                      ((Number(a.currentBalance ?? a.initialBalance ?? 0) || 0) +
                        totalBatchAmount) *
                        100
                    ) / 100,
                  updatedAt: now,
                }
              : a
          );
          localStorage.setItem(`mc_acc_${uid}_accounts`, JSON.stringify(updatedAccs));
          localStorage.setItem('mc_acc_last_accounts', JSON.stringify(updatedAccs));
        } catch {
          // ignore
        }
      }
    }

    for (const p of planned) {
      const newInst: ReceivedSalaryItemInstallment = {
        id: `inst_${p.installmentIdx}_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        linkedIncomeId: p.linkedIncomeId,
        amount: p.item.amountToReceive,
        creditNow,
        depositDate: safeDate,
        accountId: selectedAcc?.id,
        accountName: selectedAcc?.name,
        receivedAt: now,
      };
      const nextInsts = [...p.prevInstallments, newInst];
      nextReceivedMap[p.item.itemId] = {
        itemId: p.item.itemId,
        itemName: p.item.itemName,
        amount: p.nextCumulative,
        linkedIncomeId: p.linkedIncomeId,
        creditNow,
        depositDate: safeDate,
        accountId: selectedAcc?.id,
        accountName: selectedAcc?.name,
        receivedAt: now,
        installments: nextInsts,
      };
    }

    const updatedJob: LaborJob = {
      ...job,
      monthOverrides: {
        ...(job.monthOverrides || {}),
        [salaryMonth]: {
          ...prevMonthOv,
          receivedItems: nextReceivedMap,
        },
      },
    };

    return await persistUpdatedJobAndSyncIncome({
      updatedJob,
      targetMonth: salaryMonth,
      scope: 'single',
      syncWithFinance: true,
    });
  } finally {
    isBatchWriting = false;
  }
}

/**
 * Safely undo ALL installments of a separately-received item right from Composição Salarial.
 */
async function undoCompositionItemAll(params: {
  job: LaborJob;
  salaryMonth: string;
  entry: ReceivedSalaryItemEntry;
}): Promise<LaborJob> {
  const { job, salaryMonth, entry } = params;
  const uid = liveUid || auth.currentUser?.uid;
  const now = new Date().toISOString();
  const allInstallments = normalizeInstallments(entry);

  isBatchWriting = true;
  try {
    if (uid && allInstallments.length > 0) {
      for (const inst of allInstallments) {
        const depMonth = (inst.depositDate || '').slice(0, 7) || salaryMonth;
        const incomeRef = doc(db, 'users', uid, 'incomes', inst.linkedIncomeId);
        const statusId = `income_${inst.linkedIncomeId}_${depMonth}`;
        const statusRef = doc(db, 'users', uid, 'monthly_status', statusId);
        const accountRef =
          inst.creditNow && inst.accountId
            ? doc(db, 'users', uid, 'accounts', inst.accountId)
            : null;

        try {
          await runTransaction(db, async (transaction) => {
            const incSnap = await transaction.get(incomeRef);
            const statusSnap = await transaction.get(statusRef);
            const wasCredited = Boolean(statusSnap.exists() && statusSnap.data()?.isCompleted);

            if (accountRef && wasCredited && inst.amount > 0) {
              const accSnap = await transaction.get(accountRef);
              if (accSnap.exists()) {
                const data = accSnap.data();
                const cur = Number(data.currentBalance ?? data.initialBalance ?? 0);
                transaction.update(accountRef, {
                  currentBalance: Math.round((cur - inst.amount) * 100) / 100,
                  updatedAt: now,
                });
              }
            }
            if (incSnap.exists()) transaction.delete(incomeRef);
            if (statusSnap.exists()) transaction.delete(statusRef);
          });
        } catch {
          await deleteDoc(incomeRef).catch(() => {});
          await deleteDoc(statusRef).catch(() => {});
        }
        recentlyCreatedIncomeIds.delete(inst.linkedIncomeId);
        liveIncomesMap.delete(inst.linkedIncomeId);
      }
    }

    const prevMonthOv = job.monthOverrides?.[salaryMonth] || {};
    const nextReceivedMap = { ...getMonthReceivedItemsMap(job, salaryMonth) };
    delete nextReceivedMap[entry.itemId];

    const updatedJob: LaborJob = {
      ...job,
      monthOverrides: {
        ...(job.monthOverrides || {}),
        [salaryMonth]: {
          ...prevMonthOv,
          receivedItems: nextReceivedMap,
        },
      },
    };

    return await persistUpdatedJobAndSyncIncome({
      updatedJob,
      targetMonth: salaryMonth,
      scope: 'single',
      syncWithFinance: true,
    });
  } finally {
    isBatchWriting = false;
  }
}

function findJobByCompanyName(companyText: string): LaborJob | null {
  const jobs = loadCachedLaborJobs();
  if (!jobs.length) return null;
  const target = normalizeStr(companyText);
  return (
    jobs.find((j) => normalizeStr(j.companyName) === target) ||
    jobs.find((j) => target.includes(normalizeStr(j.companyName))) ||
    jobs[0] ||
    null
  );
}

function detectActiveDashboardMonth(): string {
  try {
    const candidates = document.querySelectorAll(
      'header, main button, main h2, main span, [aria-current="true"]'
    );
    const regex =
      /\b(janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|enero|febrero|marzo|mayo|junio|julio|septiembre|octubre|noviembre|diciembre|january|february|march|april|may|june|july|august|september|october|november|december|jan|fev|feb|mar|abr|apr|mai|jun|jul|ago|aug|set|sep|out|oct|nov|dez|dic|dec)\.?\s*(?:de\s*)?(20\d{2})\b/i;

    for (const el of Array.from(candidates)) {
      if ((el as HTMLElement).closest(`#${OVERLAY_ID}, #${EDITOR_OVERLAY_ID}`)) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 42) continue;
      const m = txt.match(regex);
      if (m) {
        const monthNum = MONTH_NAME_MAP[m[1].toLowerCase()];
        const yearNum = Number(m[2]);
        if (monthNum && yearNum >= 2020 && yearNum <= 2099) {
          return `${yearNum}-${String(monthNum).padStart(2, '0')}`;
        }
      }
    }
  } catch {
    // ignore
  }
  return getCurrentMonthStr();
}

function closeEditorOverlay() {
  const existing = document.getElementById(EDITOR_OVERLAY_ID);
  if (existing) existing.remove();
}

function closeBreakdownOverlay(alsoCloseUnderlyingTxModal = true) {
  armGhostClickShield(450);
  closeEditorOverlay();
  activeOverlayRefresh = null;
  const existing = document.getElementById(OVERLAY_ID);
  if (existing) existing.remove();
  if (alsoCloseUnderlyingTxModal) {
    dismissAccidentalUnderlyingTransactionModal();
    window.setTimeout(dismissAccidentalUnderlyingTransactionModal, 60);
  }
}

/**
 * Stacked Salary & Benefits Editor overlay rendered ON TOP of Composição Salarial.
 */
function openStackedSalaryEditor(params: {
  job: LaborJob;
  targetMonth: string;
  focusBenefitId?: string;
  scrollToAdd?: boolean;
  onSaved: (updatedJob: LaborJob) => void;
}) {
  closeEditorOverlay();

  const { job, targetMonth, focusBenefitId, scrollToAdd, onSaved } = params;
  const initialCalc = calculateMonthSalary(job, targetMonth);

  let baseSalaryVal = initialCalc.baseSalary;
  let extraAmountVal = initialCalc.extraAmount;
  let scope: 'single' | 'future' = 'single';
  let draftBenefits: LaborBenefit[] = initialCalc.benefits.map((b) => ({
    id: b.id,
    name: b.name,
    type: b.type,
    value: b.rawValue,
    enabled: b.enabled,
    isDeduction: Boolean(b.isDeduction),
  }));

  let newName = '';
  let newType: BenefitCalcType = 'fixed';
  let newVal = '';
  let newIsDeduction = false;
  let isSaving = false;

  const editorOverlay = document.createElement('div');
  editorOverlay.id = EDITOR_OVERLAY_ID;
  editorOverlay.setAttribute('role', 'dialog');
  editorOverlay.setAttribute('aria-modal', 'true');
  editorOverlay.style.cssText =
    'position:fixed;inset:0;z-index:10060;display:flex;align-items:flex-end;justify-content:center;padding:0;background:rgba(15,23,42,0.58);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);overflow:hidden;overscroll-behavior:contain;touch-action:none;';

  const card = document.createElement('div');
  card.style.cssText =
    'width:100%;max-width:min(100vw,460px);max-height:92dvh;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;background:#ffffff;border-radius:28px 28px 0 0;box-shadow:0 28px 70px rgba(15,23,42,0.34);border:1px solid #a7f3d0;font-family:inherit;';

  if (window.innerWidth >= 640) {
    editorOverlay.style.alignItems = 'center';
    editorOverlay.style.padding = '16px';
    card.style.borderRadius = '28px';
  }

  const computeLiveTotal = () => {
    const benNet = draftBenefits.reduce((sum, b) => {
      if (!b.enabled) return sum;
      const calcAmt =
        b.type === 'percent' ? Math.round((baseSalaryVal * b.value) / 100) : b.value;
      return sum + (b.isDeduction ? -calcAmt : calcAmt);
    }, 0);
    return Math.max(0, Math.round((baseSalaryVal + benNet + extraAmountVal) * 100) / 100);
  };

  const buildUpdatedJob = (): LaborJob => {
    const newBase = Math.max(0, Number(baseSalaryVal) || 0);
    const newExtra = Math.max(0, Number(extraAmountVal) || 0);
    const prevSnap = getEffectiveSalarySnapshot(job, targetMonth);

    if (scope === 'future') {
      const nextSnap = {
        effectiveFromMonth: targetMonth,
        baseSalary: newBase,
        benefits: draftBenefits.map((b) => ({ ...b })),
        deductionPercent: 0,
      };
      const existingHistory = (job.salaryHistory || []).filter(
        (s) => s.effectiveFromMonth !== targetMonth
      );
      const nextHistory = [...existingHistory, nextSnap].sort((a, b) =>
        a.effectiveFromMonth.localeCompare(b.effectiveFromMonth)
      );
      const nextOverrides: Record<string, any> = { ...(job.monthOverrides || {}) };
      const existingReceivedItems = job.monthOverrides?.[targetMonth]?.receivedItems;
      if (
        newExtra > 0 ||
        (existingReceivedItems && Object.keys(existingReceivedItems).length > 0)
      ) {
        nextOverrides[targetMonth] = {
          ...(newExtra > 0 ? { extraAmount: newExtra } : {}),
          ...(existingReceivedItems ? { receivedItems: existingReceivedItems } : {}),
        };
      } else {
        delete nextOverrides[targetMonth];
      }

      return {
        ...job,
        salaryHistory: nextHistory,
        monthOverrides: nextOverrides,
      };
    }

    const baseBenefitsMap = new Map<string, LaborBenefit>(
      (prevSnap.benefits || []).map((b) => [b.id, b])
    );
    const prevOv = job.monthOverrides?.[targetMonth] || {};

    const disabledBenefitIds: string[] = [];
    const enabledBenefitIds: string[] = [];
    const benefitValueOverrides: Record<string, number> = {};
    const benefitTypeOverrides: Record<string, BenefitCalcType> = {};
    const singleMonthBenefits: LaborBenefit[] = [];

    for (const draft of draftBenefits) {
      const baseItem = baseBenefitsMap.get(draft.id);
      if (baseItem) {
        if (draft.enabled) {
          if (!baseItem.enabled) enabledBenefitIds.push(draft.id);
        } else {
          disabledBenefitIds.push(draft.id);
        }
        if (Math.abs(draft.value - baseItem.value) >= 0.001) {
          benefitValueOverrides[draft.id] = draft.value;
        }
        if (draft.type !== baseItem.type) {
          benefitTypeOverrides[draft.id] = draft.type;
        }
      } else {
        singleMonthBenefits.push({ ...draft });
      }
    }

    for (const baseItem of prevSnap.benefits || []) {
      if (!draftBenefits.some((d) => d.id === baseItem.id)) {
        disabledBenefitIds.push(baseItem.id);
      }
    }

    return {
      ...job,
      monthOverrides: {
        ...(job.monthOverrides || {}),
        [targetMonth]: {
          ...prevOv,
          baseSalary: newBase,
          extraAmount: newExtra,
          disabledBenefitIds,
          enabledBenefitIds,
          benefitValueOverrides,
          benefitTypeOverrides,
          singleMonthBenefits,
          extraBenefits: [],
        },
      },
    };
  };

  const renderEditor = () => {
    const liveTotal = computeLiveTotal();

    const benefitsHtml = draftBenefits
      .map((b, idx) => {
        const isDed = Boolean(b.isDeduction);
        const calcAmt =
          b.type === 'percent' ? Math.round((baseSalaryVal * b.value) / 100) : b.value;
        const borderCol = isDed ? '#fecdd3' : b.enabled ? '#a7f3d0' : '#e2e8f0';
        const bgCol = isDed ? '#fff1f2' : b.enabled ? '#f0fdf4' : '#f8fafc';
        return `
          <div data-ben-row="${escapeHtml(b.id)}" style="width:100%;max-width:100%;box-sizing:border-box;border-radius:14px;border:1px solid ${borderCol};background:${bgCol};padding:10px 11px;display:flex;flex-direction:column;gap:8px;opacity:${
          b.enabled ? '1' : '0.62'
        };">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;">
              <label style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;cursor:pointer;">
                <input type="checkbox" data-ben-toggle="${idx}" ${
          b.enabled ? 'checked' : ''
        } style="width:16px;height:16px;flex-shrink:0;accent-color:${
          isDed ? '#e11d48' : '#059669'
        };cursor:pointer;" />
                <span style="font-size:12.5px;font-weight:900;color:${
                  isDed ? '#be123c' : '#0f172a'
                };white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(
          b.name
        )}</span>
                ${
                  isDed
                    ? `<span style="font-size:8.5px;font-weight:900;text-transform:uppercase;background:#ffe4e6;color:#be123c;padding:1px 6px;border-radius:9999px;flex-shrink:0;">Desconto</span>`
                    : ''
                }
              </label>
              <button type="button" data-ben-del="${idx}" title="Remover" style="width:28px;height:28px;border-radius:9px;border:1px solid #fecdd3;background:#ffffff;color:#e11d48;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;">${TRASH_ICON_SVG}</button>
            </div>
            <div style="display:flex;align-items:center;gap:6px;min-width:0;">
              <select data-ben-type="${idx}" style="width:74px;flex-shrink:0;padding:7px 6px;border-radius:10px;border:1px solid #cbd5e1;background:#ffffff;font-size:11px;font-weight:800;color:#0f172a;">
                <option value="fixed" ${b.type === 'fixed' ? 'selected' : ''}>Fixo $</option>
                <option value="percent" ${b.type === 'percent' ? 'selected' : ''}>% Base</option>
              </select>
              <input type="number" inputmode="decimal" step="any" data-ben-val="${idx}" value="${
          b.value
        }" style="flex:1;min-width:0;padding:7px 10px;border-radius:10px;border:1px solid #cbd5e1;background:#ffffff;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;font-weight:900;color:#0f172a;" />
              <span data-ben-calc="${idx}" style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:900;color:${
          isDed ? '#e11d48' : '#059669'
        };white-space:nowrap;flex-shrink:0;">${isDed ? '-' : '+'}${escapeHtml(
          formatCurrency(calcAmt, job.currency)
        )}</span>
            </div>
          </div>
        `;
      })
      .join('');

    card.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:15px 18px;background:linear-gradient(135deg,#059669,#0d9488);color:#ffffff;flex-shrink:0;">
        <div style="min-width:0;">
          <div style="font-size:10px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#a7f3d0;">Editar Composição Salarial</div>
          <div style="font-size:14.5px;font-weight:900;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-transform:capitalize;">${escapeHtml(
            job.companyName
          )} • ${escapeHtml(formatMonthLabel(targetMonth))}</div>
        </div>
        <button type="button" data-close-ed style="width:32px;height:32px;border-radius:10px;border:none;background:rgba(255,255,255,0.2);color:#ffffff;font-size:16px;font-weight:900;cursor:pointer;flex-shrink:0;">✕</button>
      </div>

      <div data-ed-scroll style="padding:14px 16px 18px;overflow-y:auto;overflow-x:hidden;overscroll-behavior-x:none;overscroll-behavior-y:contain;touch-action:pan-y;display:flex;flex-direction:column;gap:12px;width:100%;box-sizing:border-box;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div style="min-width:0;">
            <label style="display:block;font-size:9.5px;font-weight:900;text-transform:uppercase;color:#64748b;margin-bottom:4px;">Salário Básico</label>
            <input type="number" inputmode="decimal" step="any" data-ed-base value="${baseSalaryVal}" style="width:100%;box-sizing:border-box;padding:9px 11px;border-radius:12px;border:1px solid #cbd5e1;background:#f8fafc;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13.5px;font-weight:900;color:#0f172a;" />
          </div>
          <div style="min-width:0;">
            <label style="display:block;font-size:9.5px;font-weight:900;text-transform:uppercase;color:#64748b;margin-bottom:4px;">Extras do Mês</label>
            <input type="number" inputmode="decimal" step="any" data-ed-extra value="${extraAmountVal}" style="width:100%;box-sizing:border-box;padding:9px 11px;border-radius:12px;border:1px solid #cbd5e1;background:#f8fafc;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13.5px;font-weight:900;color:#0f172a;" />
          </div>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;width:100%;box-sizing:border-box;">
          <div style="font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;">Benefícios & Descontos (${draftBenefits.length})</div>
          ${benefitsHtml}
        </div>

        <div data-add-box style="width:100%;max-width:100%;box-sizing:border-box;border-radius:16px;border:1px dashed ${
          newIsDeduction ? '#fda4af' : '#6ee7b7'
        };background:${newIsDeduction ? '#fff1f2' : '#ecfdf5'};padding:12px;display:flex;flex-direction:column;gap:8px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <span style="font-size:10.5px;font-weight:900;color:${
              newIsDeduction ? '#be123c' : '#047857'
            };">＋ Novo Benefício ou Desconto</span>
            <div style="display:flex;gap:4px;">
              <button type="button" data-new-kind="add" style="padding:4px 8px;border-radius:8px;border:none;font-size:10px;font-weight:900;cursor:pointer;background:${
                !newIsDeduction ? '#059669' : '#ffffff'
              };color:${!newIsDeduction ? '#ffffff' : '#475569'};">+ Benefício</button>
              <button type="button" data-new-kind="ded" style="padding:4px 8px;border-radius:8px;border:none;font-size:10px;font-weight:900;cursor:pointer;background:${
                newIsDeduction ? '#e11d48' : '#ffffff'
              };color:${newIsDeduction ? '#ffffff' : '#475569'};">− Desconto</button>
            </div>
          </div>
          <input type="text" data-new-name value="${escapeHtml(
            newName
          )}" placeholder="${
      newIsDeduction ? 'Ex: Antecipação / Adelanto' : 'Ex: Bônus assistência, Noturno'
    }" style="width:100%;box-sizing:border-box;padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;background:#ffffff;font-size:12.5px;font-weight:700;color:#0f172a;" />
          <div style="display:flex;gap:6px;">
            <select data-new-type style="width:84px;flex-shrink:0;padding:8px 6px;border-radius:10px;border:1px solid #cbd5e1;background:#ffffff;font-size:11px;font-weight:800;color:#0f172a;">
              <option value="fixed" ${newType === 'fixed' ? 'selected' : ''}>Fixo $</option>
              <option value="percent" ${newType === 'percent' ? 'selected' : ''}>% Base</option>
            </select>
            <input type="number" inputmode="decimal" step="any" data-new-val value="${escapeHtml(
              newVal
            )}" placeholder="Valor" style="flex:1;min-width:0;padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;background:#ffffff;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;font-weight:900;color:#0f172a;" />
            <button type="button" data-add-item-btn style="padding:8px 13px;border-radius:10px;border:none;background:${
              newIsDeduction ? '#e11d48' : '#059669'
            };color:#ffffff;font-size:11px;font-weight:900;cursor:pointer;flex-shrink:0;">Adicionar</button>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;background:#f1f5f9;padding:4px;border-radius:12px;">
          <button type="button" data-scope="single" style="padding:8px;border-radius:9px;border:none;font-size:11px;font-weight:900;cursor:pointer;background:${
            scope === 'single' ? '#ffffff' : 'transparent'
          };color:${scope === 'single' ? '#047857' : '#64748b'};">Somente este mês</button>
          <button type="button" data-scope="future" style="padding:8px;border-radius:9px;border:none;font-size:11px;font-weight:900;cursor:pointer;background:${
            scope === 'future' ? '#ffffff' : 'transparent'
          };color:${scope === 'future' ? '#047857' : '#64748b'};">Este mês e futuros</button>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;padding:11px 14px;border-radius:14px;background:#ecfdf5;border:1px solid #a7f3d0;">
          <span style="font-size:12px;font-weight:900;color:#065f46;">Novo Total Líquido</span>
          <span data-ed-total style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:15px;font-weight:900;color:#047857;">${escapeHtml(
            formatCurrency(liveTotal, job.currency)
          )}</span>
        </div>

        <div style="display:grid;grid-template-columns:1fr 2fr;gap:8px;">
          <button type="button" data-close-ed style="padding:12px;border-radius:14px;border:1px solid #e2e8f0;background:#ffffff;color:#475569;font-size:12px;font-weight:800;cursor:pointer;">Cancelar</button>
          <button type="button" data-save-ed ${
            isSaving ? 'disabled' : ''
          } style="padding:12px;border-radius:14px;border:none;background:linear-gradient(135deg,#059669,#0d9488);color:#ffffff;font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;cursor:pointer;">${
      isSaving ? 'Salvando...' : 'Salvar Composição'
    }</button>
        </div>
      </div>
    `;

    card.querySelectorAll('[data-close-ed]').forEach((b) =>
      b.addEventListener('click', closeEditorOverlay)
    );

    const refreshLiveTotalDom = () => {
      const totEl = card.querySelector('[data-ed-total]');
      if (totEl) totEl.textContent = formatCurrency(computeLiveTotal(), job.currency);
    };

    const baseInp = card.querySelector<HTMLInputElement>('[data-ed-base]');
    baseInp?.addEventListener('input', () => {
      baseSalaryVal = Math.max(0, Number(baseInp.value) || 0);
      draftBenefits.forEach((b, idx) => {
        const span = card.querySelector(`[data-ben-calc="${idx}"]`);
        if (span) {
          const cAmt =
            b.type === 'percent' ? Math.round((baseSalaryVal * b.value) / 100) : b.value;
          span.textContent = `${b.isDeduction ? '-' : '+'}${formatCurrency(cAmt, job.currency)}`;
        }
      });
      refreshLiveTotalDom();
    });

    const extraInp = card.querySelector<HTMLInputElement>('[data-ed-extra]');
    extraInp?.addEventListener('input', () => {
      extraAmountVal = Math.max(0, Number(extraInp.value) || 0);
      refreshLiveTotalDom();
    });

    card.querySelectorAll<HTMLInputElement>('[data-ben-toggle]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.benToggle);
        if (!Number.isNaN(idx) && draftBenefits[idx]) {
          draftBenefits[idx] = { ...draftBenefits[idx], enabled: chk.checked };
          renderEditor();
        }
      });
    });

    card.querySelectorAll<HTMLSelectElement>('[data-ben-type]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const idx = Number(sel.dataset.benType);
        if (!Number.isNaN(idx) && draftBenefits[idx]) {
          draftBenefits[idx] = {
            ...draftBenefits[idx],
            type: sel.value === 'percent' ? 'percent' : 'fixed',
          };
          renderEditor();
        }
      });
    });

    card.querySelectorAll<HTMLInputElement>('[data-ben-val]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.dataset.benVal);
        if (!Number.isNaN(idx) && draftBenefits[idx]) {
          const val = Math.max(0, Number(inp.value) || 0);
          draftBenefits[idx] = { ...draftBenefits[idx], value: val };
          const b = draftBenefits[idx];
          const cAmt = b.type === 'percent' ? Math.round((baseSalaryVal * val) / 100) : val;
          const span = card.querySelector(`[data-ben-calc="${idx}"]`);
          if (span) {
            span.textContent = `${b.isDeduction ? '-' : '+'}${formatCurrency(cAmt, job.currency)}`;
          }
          refreshLiveTotalDom();
        }
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-ben-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.benDel);
        if (!Number.isNaN(idx)) {
          draftBenefits.splice(idx, 1);
          renderEditor();
        }
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-new-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        newIsDeduction = btn.dataset.newKind === 'ded';
        renderEditor();
      });
    });

    const newNameInp = card.querySelector<HTMLInputElement>('[data-new-name]');
    newNameInp?.addEventListener('input', () => {
      newName = newNameInp.value;
    });
    const newTypeSel = card.querySelector<HTMLSelectElement>('[data-new-type]');
    newTypeSel?.addEventListener('change', () => {
      newType = newTypeSel.value === 'percent' ? 'percent' : 'fixed';
    });
    const newValInp = card.querySelector<HTMLInputElement>('[data-new-val]');
    newValInp?.addEventListener('input', () => {
      newVal = newValInp.value;
    });

    card.querySelector('[data-add-item-btn]')?.addEventListener('click', () => {
      const cleanName = newName.trim();
      const num = Math.max(0, Number(newVal.replace(',', '.')) || 0);
      if (!cleanName || num <= 0) return;
      draftBenefits.push({
        id: `ben_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        name: cleanName,
        type: newType,
        value: num,
        enabled: true,
        isDeduction: newIsDeduction,
      });
      newName = '';
      newVal = '';
      renderEditor();
    });

    card.querySelectorAll<HTMLButtonElement>('[data-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        scope = btn.dataset.scope === 'future' ? 'future' : 'single';
        renderEditor();
      });
    });

    card.querySelector('[data-save-ed]')?.addEventListener('click', async () => {
      if (isSaving) return;
      isSaving = true;
      renderEditor();
      try {
        const nextJob = buildUpdatedJob();
        const saved = await persistUpdatedJobAndSyncIncome({
          updatedJob: nextJob,
          targetMonth,
          scope,
          syncWithFinance: true,
        });
        closeEditorOverlay();
        onSaved(saved);
      } catch (err) {
        console.warn('[SalaryBreakdown] Failed to save stacked editor:', err);
        isSaving = false;
        renderEditor();
      }
    });
  };

  renderEditor();
  editorOverlay.appendChild(card);
  editorOverlay.addEventListener('click', (e) => {
    if (e.target === editorOverlay && !isSaving) closeEditorOverlay();
  });
  document.body.appendChild(editorOverlay);

  if (scrollToAdd) {
    window.setTimeout(() => {
      card.querySelector('[data-add-box]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
  } else if (focusBenefitId) {
    window.setTimeout(() => {
      card
        .querySelector(`[data-ben-row="${focusBenefitId}"]`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
  }
}

/**
 * Interactive Composição Salarial overlay with multi-select checkboxes, net Salário Básico
 * (automatically deducting Adelantos/discounts), 1-tap Undo, and bidirectional Firestore reconciliation.
 */
function renderSalaryBreakdownOverlay(initialJob: LaborJob, initialMonth: string) {
  closeBreakdownOverlay(false);
  armGhostClickShield(350);

  let activeJob: LaborJob =
    liveJobs.find((j) => j.id === initialJob.id) || initialJob;
  let currentMonth = initialMonth;
  let savedFlashMsg: string | null = null;

  const selectedMap = new Map<string, number>();
  let editingPartialId: string | null = null;
  let whenMode: 'now' | 'schedule' = 'now';
  let depositDate = formatLocalDateYYYYMMDD(new Date());
  let selectedAccountId =
    activeJob.defaultAccountId || loadCachedAccounts()[0]?.id || '';
  let isProcessingBatch = false;
  let undoingItemId: string | null = null;

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:10050;display:flex;align-items:flex-end;justify-content:center;padding:0;background:rgba(15,23,42,0.55);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);overflow:hidden;overscroll-behavior:contain;touch-action:none;';

  const card = document.createElement('div');
  card.style.cssText =
    'width:100%;max-width:min(100vw,460px);max-height:92dvh;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;background:#ffffff;border-radius:28px 28px 0 0;box-shadow:0 28px 70px rgba(15,23,42,0.34);border:1px solid #a7f3d0;font-family:inherit;';

  if (window.innerWidth >= 640) {
    overlay.style.alignItems = 'center';
    overlay.style.padding = '16px';
    card.style.borderRadius = '28px';
  }

  const showToast = (msg: string) => {
    savedFlashMsg = msg;
    renderContent();
    window.setTimeout(() => {
      savedFlashMsg = null;
      if (document.getElementById(OVERLAY_ID)) renderContent();
    }, 3400);
  };

  const openEditorFromBreakdown = (focusItemId?: string, scrollToAdd?: boolean) => {
    openStackedSalaryEditor({
      job: activeJob,
      targetMonth: currentMonth,
      focusBenefitId: focusItemId,
      scrollToAdd,
      onSaved: (updatedJob) => {
        activeJob = updatedJob;
        selectedMap.clear();
        editingPartialId = null;
        showToast('Composição atualizada aqui e em Meus Trabalhos!');
      },
    });
  };

  interface ReceivableLine {
    itemId: string;
    name: string;
    subtitle?: string;
    pctTag?: string;
    fullAmount: number;
    alreadyReceived: number;
    remainingAmount: number;
    existingEntry?: ReceivedSalaryItemEntry;
    isBase?: boolean;
    editTargetId?: string;
  }

  const renderContent = () => {
    const fresh = liveJobs.find((j) => j.id === activeJob.id);
    if (fresh) activeJob = fresh;

    const calc = calculateMonthSalary(activeJob, currentMonth);
    const { additions, deductions, totalDeductions, netBaseReceivable } =
      computeSalaryReceivableAmounts(calc);
    const receivedMap = getMonthReceivedItemsMap(activeJob, currentMonth);
    const accounts = loadCachedAccounts();
    if (!selectedAccountId && accounts[0]) {
      selectedAccountId = activeJob.defaultAccountId || accounts[0].id;
    }

    const lines: ReceivableLine[] = [];

    if (calc.baseSalary > 0) {
      const baseRec = receivedMap['__base__'];
      const basePaid = Math.round((Number(baseRec?.amount) || 0) * 100) / 100;
      const baseRem = Math.max(0, Math.round((netBaseReceivable - basePaid) * 100) / 100);
      lines.push({
        itemId: '__base__',
        name: 'Salário Básico',
        subtitle:
          totalDeductions > 0
            ? `Bruto ${formatCurrency(calc.baseSalary, activeJob.currency)} − Descontos ${formatCurrency(
                totalDeductions,
                activeJob.currency
              )}`
            : undefined,
        fullAmount: netBaseReceivable,
        alreadyReceived: basePaid,
        remainingAmount: baseRem,
        existingEntry: baseRec,
        isBase: true,
      });
    }

    for (const b of additions) {
      const rec = receivedMap[b.id];
      const paid = Math.round((Number(rec?.amount) || 0) * 100) / 100;
      const rem = Math.max(0, Math.round((b.calculatedAmount - paid) * 100) / 100);
      lines.push({
        itemId: b.id,
        name: b.name,
        pctTag: b.type === 'percent' ? `(${b.rawValue}%)` : undefined,
        fullAmount: b.calculatedAmount,
        alreadyReceived: paid,
        remainingAmount: rem,
        existingEntry: rec,
        editTargetId: b.id,
      });
    }

    if (calc.extraAmount > 0) {
      const rec = receivedMap['__extra__'];
      const paid = Math.round((Number(rec?.amount) || 0) * 100) / 100;
      const rem = Math.max(0, Math.round((calc.extraAmount - paid) * 100) / 100);
      lines.push({
        itemId: '__extra__',
        name: 'Extras / Bônus do mês',
        fullAmount: calc.extraAmount,
        alreadyReceived: paid,
        remainingAmount: rem,
        existingEntry: rec,
      });
    }

    const pendingLines = lines.filter((l) => l.remainingAmount > 0.009);
    for (const selId of Array.from(selectedMap.keys())) {
      const found = pendingLines.find((l) => l.itemId === selId);
      if (!found) {
        selectedMap.delete(selId);
      } else {
        const curVal = selectedMap.get(selId) || 0;
        if (curVal > found.remainingAmount) {
          selectedMap.set(selId, found.remainingAmount);
        }
      }
    }

    const selectedLines = pendingLines.filter((l) => selectedMap.has(l.itemId));
    const selectedTotal =
      Math.round(
        selectedLines.reduce(
          (sum, l) => sum + Math.max(0, Number(selectedMap.get(l.itemId)) || 0),
          0
        ) * 100
      ) / 100;
    const allPendingSelected =
      pendingLines.length > 0 && selectedLines.length === pendingLines.length;
    const pendingAfterBatch = Math.max(
      0,
      Math.round((calc.remainingToReceive - selectedTotal) * 100) / 100
    );

    const flashHtml = savedFlashMsg
      ? `<div style="padding:9px 12px;border-radius:12px;background:#059669;color:#ffffff;font-size:11.5px;font-weight:800;text-align:center;">✓ ${escapeHtml(
          savedFlashMsg
        )}</div>`
      : '';

    const renderReceivableRow = (line: ReceivableLine) => {
      const isFullyDone = line.remainingAmount <= 0.009 && line.alreadyReceived > 0;
      const isPartiallyDone = line.alreadyReceived > 0 && line.remainingAmount > 0.009;
      const isChecked = !isFullyDone && selectedMap.has(line.itemId);
      const chosenAmt = isChecked
        ? selectedMap.get(line.itemId) ?? line.remainingAmount
        : line.remainingAmount;
      const isEditingAmt = isChecked && editingPartialId === line.itemId;
      const isUndoingThis = undoingItemId === line.itemId;

      const statusBadgeHtml = isFullyDone
        ? `<span style="font-size:9px;font-weight:900;background:${
            line.existingEntry?.creditNow ? '#d1fae5' : '#e0f2fe'
          };color:${
            line.existingEntry?.creditNow ? '#047857' : '#0369a1'
          };padding:2px 7px;border-radius:9999px;white-space:nowrap;">${
            line.existingEntry?.creditNow
              ? '✓ Recebido'
              : `📅 ${formatShortDateBR(line.existingEntry?.depositDate || '')}`
          }</span>`
        : isPartiallyDone
        ? `<span style="font-size:9px;font-weight:900;background:#fff7ed;border:1px solid #fdba74;color:#c2410c;padding:1px 6px;border-radius:9999px;white-space:nowrap;">⏳ Já caiu ${escapeHtml(
            formatCurrency(line.alreadyReceived, activeJob.currency)
          )}</span>`
        : '';

      const checkboxHtml = isFullyDone
        ? `<span style="width:22px;height:22px;border-radius:8px;background:#10b981;color:#ffffff;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;opacity:0.75;">${CHECK_SVG}</span>`
        : `<button type="button" data-toggle-chk="${escapeHtml(
            line.itemId
          )}" aria-pressed="${isChecked ? 'true' : 'false'}" style="width:22px;height:22px;border-radius:8px;border:2px solid ${
            isChecked ? '#059669' : '#94a3b8'
          };background:${
            isChecked ? '#059669' : '#ffffff'
          };color:#ffffff;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;cursor:pointer;transition:all 140ms ease;">${
            isChecked ? CHECK_SVG : ''
          }</button>`;

      const rowBg = isChecked
        ? '#ffffff'
        : isFullyDone
        ? 'rgba(255,255,255,0.45)'
        : 'transparent';
      const rowBorder = isChecked ? '1.5px solid #10b981' : '1px dashed #d1fae5';

      const partialEditorHtml = isEditingAmt
        ? `
          <div data-stop-row style="display:flex;align-items:center;gap:6px;margin-top:6px;padding:7px 9px;border-radius:11px;background:#fffbeb;border:1px solid #fcd34d;">
            <span style="font-size:10px;font-weight:900;color:#92400e;white-space:nowrap;">Valor parcial:</span>
            <input type="number" inputmode="decimal" step="any" data-partial-inp="${escapeHtml(
              line.itemId
            )}" value="${chosenAmt}" style="flex:1;min-width:0;padding:5px 8px;border-radius:8px;border:1px solid #f59e0b;background:#ffffff;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;font-weight:900;color:#0f172a;text-align:right;" />
            <button type="button" data-partial-done="${escapeHtml(
              line.itemId
            )}" style="padding:5px 9px;border-radius:8px;border:none;background:#059669;color:#ffffff;font-size:10px;font-weight:900;cursor:pointer;">OK</button>
          </div>
        `
        : '';

      return `
        <div data-selectable-row="${isFullyDone ? '' : escapeHtml(line.itemId)}" style="padding:9px 10px;border-radius:14px;background:${rowBg};border:${rowBorder};transition:all 150ms ease;${
        isFullyDone ? '' : 'cursor:pointer;'
      }">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:9px;">
            <div style="display:flex;align-items:center;gap:9px;min-width:0;flex:1;">
              ${checkboxHtml}
              <div style="min-width:0;flex:1;">
                <div style="display:flex;align-items:center;flex-wrap:wrap;gap:5px;">
                  <span style="font-size:${line.isBase ? '13.5px' : '13px'};font-weight:${
        line.isBase ? '900' : '800'
      };color:${isFullyDone ? '#64748b' : '#0f172a'};${
        isFullyDone ? 'text-decoration:line-through;' : ''
      }">${escapeHtml(line.name)}</span>
                  ${
                    line.pctTag
                      ? `<span style="font-size:10px;font-weight:800;color:#047857;">${escapeHtml(
                          line.pctTag
                        )}</span>`
                      : ''
                  }
                  ${statusBadgeHtml}
                </div>
                ${
                  line.subtitle
                    ? `<div style="font-size:10px;font-weight:700;color:#047857;margin-top:2px;">${escapeHtml(
                        line.subtitle
                      )}</div>`
                    : ''
                }
              </div>
            </div>

            <div style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0;">
              <div style="text-align:right;">
                <div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;font-weight:900;color:${
                  isFullyDone ? '#94a3b8' : isChecked ? '#047857' : '#059669'
                };white-space:nowrap;${isFullyDone ? 'text-decoration:line-through;' : ''}">
                  ${line.isBase ? '' : '+'}${escapeHtml(
        formatCurrency(isFullyDone ? line.fullAmount : chosenAmt, activeJob.currency)
      )}
                </div>
                ${
                  isChecked && Math.abs(chosenAmt - line.remainingAmount) >= 0.01
                    ? `<div style="font-size:9px;font-weight:800;color:#d97706;">parcial de ${escapeHtml(
                        formatCurrency(line.remainingAmount, activeJob.currency)
                      )}</div>`
                    : ''
                }
              </div>

              ${
                isChecked && !isEditingAmt
                  ? `<button type="button" data-open-partial="${escapeHtml(
                      line.itemId
                    )}" title="Receber só uma parte" style="padding:3px 7px;border-radius:8px;border:1px solid #fcd34d;background:#fffbeb;color:#b45309;font-size:9.5px;font-weight:900;cursor:pointer;">Parcial</button>`
                  : ''
              }

              ${
                line.existingEntry
                  ? `<button type="button" data-undo-item="${escapeHtml(
                      line.itemId
                    )}" ${
                      isUndoingThis ? 'disabled' : ''
                    } title="Desfazer recebimento deste item" style="padding:4px 8px;border-radius:8px;border:1px solid #fecdd3;background:#fff1f2;color:#be123c;font-size:9.5px;font-weight:900;cursor:pointer;">${
                      isUndoingThis ? '...' : 'Desfazer'
                    }</button>`
                  : line.isBase
                  ? `<button type="button" data-open-full-editor title="Editar Salário Básico" style="width:24px;height:24px;border-radius:8px;border:1px solid #a7f3d0;background:#ffffff;color:#047857;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;">${EDIT_ICON_SVG}</button>`
                  : line.editTargetId
                  ? `<button type="button" data-edit-item="${escapeHtml(
                      line.editTargetId
                    )}" title="Editar ${escapeHtml(
                      line.name
                    )}" style="width:24px;height:24px;border-radius:8px;border:1px solid #a7f3d0;background:#ffffff;color:#047857;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;">${EDIT_ICON_SVG}</button>`
                  : ''
              }
            </div>
          </div>
          ${partialEditorHtml}
        </div>
      `;
    };

    const receivableRowsHtml = lines.map(renderReceivableRow).join('');

    const deductionRowsHtml = deductions
      .map((b) => {
        const pctTag =
          b.type === 'percent'
            ? `<span style="font-size:10px;font-weight:800;color:#be123c;margin-left:4px;">(${b.rawValue}%)</span>`
            : '';
        return `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:12px;background:#fff1f2;border:1px solid #fecdd3;font-size:12.5px;">
            <div style="min-width:0;flex:1;">
              <div style="display:flex;align-items:center;flex-wrap:wrap;gap:5px;font-weight:800;color:#be123c;">
                <span>${escapeHtml(b.name)}${pctTag}</span>
                <span style="font-size:8.5px;font-weight:900;text-transform:uppercase;background:#ffe4e6;color:#9f1239;padding:1px 6px;border-radius:9999px;">Abatido do Básico</span>
              </div>
            </div>
            <div style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0;">
              <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:900;color:#e11d48;white-space:nowrap;">−${escapeHtml(
                formatCurrency(b.calculatedAmount, activeJob.currency)
              )}</span>
              <button type="button" data-edit-item="${escapeHtml(
                b.id
              )}" title="Editar ${escapeHtml(
          b.name
        )}" style="width:24px;height:24px;border-radius:8px;border:1px solid #fecdd3;background:#ffffff;color:#be123c;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;">${EDIT_ICON_SVG}</button>
            </div>
          </div>
        `;
      })
      .join('');

    const totalsHtml =
      calc.separatelyReceivedTotal > 0
        ? `
          <div style="display:flex;flex-direction:column;gap:5px;padding-top:10px;margin-top:4px;border-top:2px solid #6ee7b7;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;font-weight:700;color:#475569;">
              <span>Total Líquido do Mês</span>
              <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(
                formatCurrency(calc.netTotal, activeJob.currency)
              )}</span>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;font-weight:800;color:#059669;">
              <span>Já recebido / separado</span>
              <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">−${escapeHtml(
                formatCurrency(calc.separatelyReceivedTotal, activeJob.currency)
              )}</span>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:15px;padding-top:4px;border-top:1px dashed #6ee7b7;">
              <span style="font-weight:900;color:#064e3b;">Restante Pendente</span>
              <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:900;color:#047857;white-space:nowrap;">${escapeHtml(
                formatCurrency(calc.remainingToReceive, activeJob.currency)
              )}</span>
            </div>
          </div>
        `
        : `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:10px;margin-top:4px;border-top:2px solid #6ee7b7;font-size:15px;">
            <span style="font-weight:900;color:#064e3b;">Total Líquido a Receber</span>
            <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:900;color:#047857;white-space:nowrap;">${escapeHtml(
              formatCurrency(calc.netTotal, activeJob.currency)
            )}</span>
          </div>
        `;

    const accOptionsHtml =
      accounts.length > 0
        ? accounts
            .map(
              (a) =>
                `<option value="${escapeHtml(a.id)}" ${
                  a.id === selectedAccountId ? 'selected' : ''
                }>${escapeHtml(a.name)} (${escapeHtml(a.currency)})</option>`
            )
            .join('')
        : `<option value="">Conta padrão</option>`;

    const stickyBatchBarHtml =
      selectedLines.length > 0
        ? `
          <div style="flex-shrink:0;padding:12px 16px 16px;background:#ffffff;border-top:1.5px solid #a7f3d0;box-shadow:0 -10px 28px rgba(5,150,105,0.12);display:flex;flex-direction:column;gap:9px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <div>
                <div style="font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:0.05em;color:#047857;">
                  ${selectedLines.length} ${selectedLines.length === 1 ? 'item selecionado' : 'itens selecionados'}
                </div>
                <div style="font-size:10.5px;font-weight:700;color:#64748b;">
                  Fica pendente: <strong style="color:#0f172a;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(
                    formatCurrency(pendingAfterBatch, activeJob.currency)
                  )}</strong>
                </div>
              </div>
              <div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:17px;font-weight:900;color:#047857;">
                +${escapeHtml(formatCurrency(selectedTotal, activeJob.currency))}
              </div>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;background:#f1f5f9;padding:3px;border-radius:11px;">
                <button type="button" data-batch-mode="now" style="padding:6px 4px;border-radius:8px;border:none;font-size:10px;font-weight:900;cursor:pointer;background:${
                  whenMode === 'now' ? '#059669' : 'transparent'
                };color:${whenMode === 'now' ? '#ffffff' : '#475569'};">⚡ Agora</button>
                <button type="button" data-batch-mode="schedule" style="padding:6px 4px;border-radius:8px;border:none;font-size:10px;font-weight:900;cursor:pointer;background:${
                  whenMode === 'schedule' ? '#0284c7' : 'transparent'
                };color:${whenMode === 'schedule' ? '#ffffff' : '#475569'};">📅 Agendar</button>
              </div>
              <select data-batch-acc style="width:100%;box-sizing:border-box;padding:6px 8px;border-radius:11px;border:1px solid #cbd5e1;background:#f8fafc;font-size:11px;font-weight:800;color:#0f172a;">
                ${accOptionsHtml}
              </select>
            </div>

            ${
              whenMode === 'schedule'
                ? `<input type="date" data-batch-date value="${escapeHtml(
                    depositDate
                  )}" style="width:100%;box-sizing:border-box;padding:7px 10px;border-radius:11px;border:1px solid #7dd3fc;background:#f0f9ff;font-size:12px;font-weight:800;color:#0f172a;" />`
                : ''
            }

            <button type="button" data-confirm-batch ${
              isProcessingBatch || selectedTotal <= 0 ? 'disabled' : ''
            } style="width:100%;padding:13px 16px;border-radius:15px;border:none;background:${
          whenMode === 'now'
            ? 'linear-gradient(135deg,#059669,#0d9488)'
            : 'linear-gradient(135deg,#0284c7,#0369a1)'
        };color:#ffffff;font-size:12.5px;font-weight:900;letter-spacing:0.04em;text-transform:uppercase;cursor:pointer;box-shadow:0 8px 20px rgba(5,150,105,0.28);">
              ${
                isProcessingBatch
                  ? 'Registrando...'
                  : whenMode === 'now'
                  ? `✓ Marcar selecionados como recebidos`
                  : `📅 Agendar selecionados`
              }
            </button>
          </div>
        `
        : '';

    card.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;background:linear-gradient(135deg,#059669,#0d9488);color:#ffffff;flex-shrink:0;">
        <div style="min-width:0;">
          <div style="font-size:10px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#a7f3d0;">Composição Salarial</div>
          <div style="font-size:15px;font-weight:900;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Salário • ${escapeHtml(
            activeJob.companyName
          )}</div>
          <div style="font-size:11px;font-weight:600;color:#d1fae5;">${escapeHtml(
            activeJob.role
          )}</div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          <button type="button" data-open-full-editor title="Editar salário e benefícios" style="height:34px;padding:0 10px;border-radius:12px;border:none;background:rgba(255,255,255,0.2);color:#ffffff;font-size:11px;font-weight:900;cursor:pointer;display:inline-flex;align-items:center;gap:5px;">
            ${EDIT_ICON_SVG}<span>Editar</span>
          </button>
          <button type="button" data-close-breakdown style="width:34px;height:34px;border-radius:12px;border:none;background:rgba(255,255,255,0.2);color:#ffffff;font-size:17px;font-weight:900;cursor:pointer;">✕</button>
        </div>
      </div>

      <div style="flex:1;min-height:0;padding:14px 16px 18px;overflow-y:auto;overflow-x:hidden;overscroll-behavior-x:none;overscroll-behavior-y:contain;touch-action:pan-y;display:flex;flex-direction:column;gap:11px;width:100%;box-sizing:border-box;">
        ${flashHtml}

        <div style="display:flex;align-items:center;justify-content:space-between;background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;padding:6px 8px;">
          <button type="button" data-prev-month style="width:32px;height:32px;border-radius:10px;border:none;background:#ffffff;color:#334155;font-size:16px;font-weight:900;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,0.06);">‹</button>
          <span style="font-size:12.5px;font-weight:900;color:#0f172a;text-transform:capitalize;">${escapeHtml(
            formatMonthLabel(currentMonth)
          )}</span>
          <button type="button" data-next-month style="width:32px;height:32px;border-radius:10px;border:none;background:#ffffff;color:#334155;font-size:16px;font-weight:900;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,0.06);">›</button>
        </div>

        ${
          pendingLines.length > 0
            ? `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:7px 11px;">
            <span style="font-size:10.5px;font-weight:700;color:#047857;">
              ☑️ Marque abaixo o que você já recebeu
            </span>
            <button type="button" data-toggle-all-chk style="padding:3px 9px;border-radius:8px;border:1px solid #6ee7b7;background:#ffffff;color:#047857;font-size:10px;font-weight:900;cursor:pointer;white-space:nowrap;">
              ${allPendingSelected ? 'Limpar' : 'Selecionar tudo'}
            </button>
          </div>
        `
            : ''
        }

        <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:18px;padding:12px;display:flex;flex-direction:column;gap:7px;">
          ${receivableRowsHtml}

          ${
            deductionRowsHtml
              ? `<div style="margin-top:4px;display:flex;flex-direction:column;gap:6px;">${deductionRowsHtml}</div>`
              : ''
          }

          ${totalsHtml}
        </div>

        <button type="button" data-add-benefit-btn style="width:100%;padding:11px;border-radius:14px;border:2px dashed #10b981;background:#ecfdf5;color:#047857;font-size:11.5px;font-weight:900;letter-spacing:0.04em;text-transform:uppercase;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;">
          <span>＋</span> Agregar benefício / desconto
        </button>

        ${
          selectedLines.length === 0
            ? `<button type="button" data-close-breakdown style="width:100%;padding:12px;border-radius:14px;border:none;background:#059669;color:#ffffff;font-size:12px;font-weight:900;letter-spacing:0.04em;text-transform:uppercase;cursor:pointer;">Fechar</button>`
            : ''
        }
      </div>

      ${stickyBatchBarHtml}
    `;

    card.querySelectorAll('[data-close-breakdown]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeBreakdownOverlay(true);
      });
    });

    card.querySelector('[data-prev-month]')?.addEventListener('click', () => {
      currentMonth = shiftMonthStr(currentMonth, -1);
      selectedMap.clear();
      editingPartialId = null;
      renderContent();
    });

    card.querySelector('[data-next-month]')?.addEventListener('click', () => {
      currentMonth = shiftMonthStr(currentMonth, 1);
      selectedMap.clear();
      editingPartialId = null;
      renderContent();
    });

    card.querySelectorAll('[data-open-full-editor]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openEditorFromBreakdown();
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-edit-item]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openEditorFromBreakdown(btn.dataset.editItem);
      });
    });

    card.querySelector('[data-add-benefit-btn]')?.addEventListener('click', () => {
      openEditorFromBreakdown(undefined, true);
    });

    card.querySelector('[data-toggle-all-chk]')?.addEventListener('click', () => {
      if (allPendingSelected) {
        selectedMap.clear();
      } else {
        for (const l of pendingLines) {
          selectedMap.set(l.itemId, l.remainingAmount);
        }
      }
      editingPartialId = null;
      renderContent();
    });

    const toggleItemSelection = (itemId: string) => {
      const line = pendingLines.find((l) => l.itemId === itemId);
      if (!line) return;
      if (selectedMap.has(itemId)) {
        selectedMap.delete(itemId);
        if (editingPartialId === itemId) editingPartialId = null;
      } else {
        selectedMap.set(itemId, line.remainingAmount);
      }
      renderContent();
    };

    card.querySelectorAll<HTMLButtonElement>('[data-toggle-chk]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.toggleChk || '';
        if (id) toggleItemSelection(id);
      });
    });

    card.querySelectorAll<HTMLElement>('[data-selectable-row]').forEach((row) => {
      const id = row.dataset.selectableRow || '';
      if (!id) return;
      row.addEventListener('click', (e) => {
        const tgt = e.target as HTMLElement | null;
        if (tgt?.closest('button, input, select, [data-stop-row]')) return;
        toggleItemSelection(id);
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-open-partial]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        editingPartialId = btn.dataset.openPartial || null;
        renderContent();
        window.setTimeout(() => {
          const inp = card.querySelector<HTMLInputElement>(
            `[data-partial-inp="${editingPartialId}"]`
          );
          inp?.focus();
          inp?.select();
        }, 40);
      });
    });

    card.querySelectorAll<HTMLInputElement>('[data-partial-inp]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const id = inp.dataset.partialInp || '';
        const line = pendingLines.find((l) => l.itemId === id);
        if (!line) return;
        const val = Math.max(0, Math.min(line.remainingAmount, Number(inp.value) || 0));
        selectedMap.set(id, Math.round(val * 100) / 100);
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          editingPartialId = null;
          renderContent();
        }
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-partial-done]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        editingPartialId = null;
        renderContent();
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-undo-item]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const itemId = btn.dataset.undoItem || '';
        const entry = receivedMap[itemId];
        if (!itemId || !entry || undoingItemId) return;
        undoingItemId = itemId;
        renderContent();
        try {
          const updated = await undoCompositionItemAll({
            job: activeJob,
            salaryMonth: currentMonth,
            entry,
          });
          activeJob = updated;
          undoingItemId = null;
          showToast(`${entry.itemName} voltou a ficar pendente na composição!`);
        } catch (err) {
          console.warn('[SalaryBreakdown] Undo item failed:', err);
          undoingItemId = null;
          renderContent();
        }
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-batch-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        whenMode = btn.dataset.batchMode === 'schedule' ? 'schedule' : 'now';
        renderContent();
      });
    });

    const batchAccSel = card.querySelector<HTMLSelectElement>('[data-batch-acc]');
    batchAccSel?.addEventListener('change', () => {
      selectedAccountId = batchAccSel.value;
    });

    const batchDateInp = card.querySelector<HTMLInputElement>('[data-batch-date]');
    batchDateInp?.addEventListener('change', () => {
      depositDate = batchDateInp.value || formatLocalDateYYYYMMDD(new Date());
    });

    card.querySelector('[data-confirm-batch]')?.addEventListener('click', async () => {
      if (isProcessingBatch || selectedLines.length === 0) return;
      const batchPayload: BatchReceiveItemPayload[] = selectedLines
        .map((l) => ({
          itemId: l.itemId,
          itemName: l.name,
          fullItemAmount: l.fullAmount,
          amountToReceive: Math.max(
            0,
            Math.min(l.remainingAmount, Number(selectedMap.get(l.itemId)) || l.remainingAmount)
          ),
        }))
        .filter((p) => p.amountToReceive > 0);

      if (batchPayload.length === 0) return;

      isProcessingBatch = true;
      renderContent();
      try {
        const updated = await batchMarkCompositionItemsReceived({
          job: activeJob,
          salaryMonth: currentMonth,
          items: batchPayload,
          creditNow: whenMode === 'now',
          depositDate:
            whenMode === 'now' ? formatLocalDateYYYYMMDD(new Date()) : depositDate,
          accountId: selectedAccountId,
        });
        activeJob = updated;
        selectedMap.clear();
        editingPartialId = null;
        isProcessingBatch = false;

        const sumFormatted = formatCurrency(
          batchPayload.reduce((s, p) => s + p.amountToReceive, 0),
          activeJob.currency
        );
        showToast(
          whenMode === 'now'
            ? `${batchPayload.length} ${
                batchPayload.length === 1 ? 'item creditado' : 'itens creditados'
              } (${sumFormatted})! O restante continua pendente.`
            : `${batchPayload.length} ${
                batchPayload.length === 1 ? 'item agendado' : 'itens agendados'
              } (${sumFormatted}) para ${formatShortDateBR(depositDate)}!`
        );
      } catch (err) {
        console.warn('[SalaryBreakdown] Batch receive failed:', err);
        isProcessingBatch = false;
        renderContent();
      }
    });
  };

  activeOverlayRefresh = () => {
    if (document.getElementById(OVERLAY_ID)) {
      renderContent();
    }
  };

  renderContent();
  overlay.appendChild(card);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      e.preventDefault();
      e.stopPropagation();
      closeBreakdownOverlay(true);
    }
  });

  document.body.appendChild(overlay);

  void reconcileSalaryItemsWithLiveIncomes();
}

function decorateSalaryIncomeRows() {
  if (typeof document === 'undefined') return;
  const jobs = loadCachedLaborJobs();
  if (!jobs.length) return;

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const salaryTextNodes: Text[] = [];
  let current: Node | null;
  while ((current = walker.nextNode())) {
    const txt = (current.textContent || '').trim();
    if (/^Sal[aá]rio\s*[•·-]\s*.+$/i.test(txt)) {
      salaryTextNodes.push(current as Text);
    }
  }

  for (const node of salaryTextNodes) {
    const parent = node.parentElement;
    if (!parent) continue;
    if (
      parent.closest(
        `#${OVERLAY_ID}, #${EDITOR_OVERLAY_ID}, #sisfinz-partial-receipt-overlay, #sisfinz-salary-advance-receipt-overlay`
      ) ||
      parent.closest('input, textarea, select') ||
      parent.closest('[data-labor-overlay]')
    ) {
      continue;
    }

    const txt = (node.textContent || '').trim();
    const companyName = txt.replace(/^Sal[aá]rio\s*[•·-]\s*/i, '').trim();
    if (!companyName) continue;

    const job = findJobByCompanyName(companyName);
    if (!job) continue;

    const el = parent as HTMLElement;
    if (el.dataset.sisfinzSalaryDecorated === '1') continue;
    el.dataset.sisfinzSalaryDecorated = '1';
    el.dataset.sisfinzSalaryCompany = companyName;
    el.style.cursor = 'pointer';

    const existingChip = el.parentElement?.querySelector(`.${BADGE_CLASS}`);
    if (!existingChip) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = BADGE_CLASS;
      chip.dataset.sisfinzSalaryCompany = companyName;
      chip.textContent = 'Ver composição salarial';
      chip.style.cssText =
        'display:inline-flex;align-items:center;gap:4px;margin-top:4px;padding:2px 8px;border-radius:9999px;border:1px solid #a7f3d0;background:#ecfdf5;color:#047857;font-size:10px;font-weight:800;letter-spacing:0.02em;cursor:pointer;line-height:1.4;';
      chip.addEventListener('pointerdown', (e) => e.stopPropagation());
      chip.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
      el.insertAdjacentElement('afterend', chip);
    }
  }
}

/**
 * Adds a sleek emerald "Total: $ X" pill right next to every "⏳ Parcial • Já caiu ..." badge
 * on partial-receipt income cards (both Salário and any regular partial income), so the user
 * sees at a glance: (1) how much already landed, (2) the full total of the income, and
 * (3) how much is still pending on the right.
 */
function decoratePartialTotalBadges() {
  if (typeof document === 'undefined') return;

  // Clean up any orphaned total badges whose partial badge was removed
  const existingTotals = document.querySelectorAll<HTMLElement>(`.${TOTAL_BADGE_CLASS}`);
  for (const totEl of Array.from(existingTotals)) {
    const prev = totEl.previousElementSibling;
    if (!prev || !prev.classList.contains(PARTIAL_BADGE_CLASS)) {
      totEl.remove();
    }
  }

  const partialBadges = document.querySelectorAll<HTMLElement>(`.${PARTIAL_BADGE_CLASS}`);
  if (partialBadges.length === 0) return;

  const activeMonth = detectActiveDashboardMonth();
  let localPartialEntries: Array<{
    incomeName?: string;
    month?: string;
    originalAmount?: number;
    receivedSoFar?: number;
    remainingAmount?: number;
    currency?: CurrencyCode;
  }> = [];
  try {
    const raw = localStorage.getItem(PARTIAL_STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        localPartialEntries = Object.values(parsed);
      }
    }
  } catch {
    // ignore
  }

  for (const pBadge of Array.from(partialBadges)) {
    const row =
      (pBadge.closest('.rounded-2xl, .rounded-3xl, [class*="rounded-"]') as HTMLElement | null) ||
      pBadge.parentElement;
    if (!row) continue;

    const h4Text = (row.querySelector('h4')?.textContent || '').trim();
    const normTitle = normalizeStr(h4Text);

    let totalAmount = 0;
    let currency: CurrencyCode = 'ARS';

    // 1. Live Firestore income doc (most authoritative)
    if (normTitle) {
      for (const inc of liveIncomesMap.values()) {
        if (normalizeStr(inc.name || '') !== normTitle) continue;
        const pp = inc.partialPending?.[activeMonth];
        if (pp) {
          const orig = Number(pp.originalAmount) || 0;
          const sum = Math.round(((Number(pp.receivedSoFar) || 0) + (Number(pp.remainingAmount) || 0)) * 100) / 100;
          totalAmount = orig > 0 ? orig : sum;
          currency = inc.currency || currency;
          break;
        }
      }
    }

    // 2. Fallback to local partial store
    if (totalAmount <= 0 && normTitle) {
      const localMatch = localPartialEntries.find(
        (e) => e.month === activeMonth && normalizeStr(e.incomeName || '') === normTitle
      );
      if (localMatch) {
        const orig = Number(localMatch.originalAmount) || 0;
        const sum =
          Math.round(
            ((Number(localMatch.receivedSoFar) || 0) + (Number(localMatch.remainingAmount) || 0)) *
              100
          ) / 100;
        totalAmount = orig > 0 ? orig : sum;
        if (localMatch.currency) currency = localMatch.currency;
      }
    }

    // 3. Fallback to LaborJob monthly netTotal for Salário rows
    if (totalAmount <= 0 && /^Sal[aá]rio\s*[•·-]/i.test(h4Text)) {
      const company = h4Text.replace(/^Sal[aá]rio\s*[•·-]\s*/i, '').trim();
      const job = findJobByCompanyName(company);
      if (job) {
        const calc = calculateMonthSalary(job, activeMonth);
        if (calc.netTotal > 0) {
          totalAmount = calc.netTotal;
          currency = job.currency;
        }
      }
    }

    const nextSib = pBadge.nextElementSibling as HTMLElement | null;
    const existingTotalBadge =
      nextSib && nextSib.classList.contains(TOTAL_BADGE_CLASS) ? nextSib : null;

    if (totalAmount <= 0) {
      if (existingTotalBadge) existingTotalBadge.remove();
      continue;
    }

    const label = `Total: ${formatCurrency(totalAmount, currency)}`;

    if (existingTotalBadge) {
      if (existingTotalBadge.textContent !== label) {
        existingTotalBadge.textContent = label;
      }
    } else {
      const totalBadge = document.createElement('span');
      totalBadge.className = TOTAL_BADGE_CLASS;
      totalBadge.textContent = label;
      totalBadge.style.cssText =
        'display:inline-flex;align-items:center;gap:4px;margin-top:4px;margin-left:6px;padding:2px 8px;border-radius:9999px;background:#ecfdf5;border:1px solid #6ee7b7;color:#047857;font-size:10px;font-weight:800;line-height:1.4;white-space:nowrap;';
      pBadge.insertAdjacentElement('afterend', totalBadge);
    }
  }
}

function attachFirestoreListeners(uid: string) {
  if (unsubJobs) unsubJobs();
  if (unsubIncomes) unsubIncomes();
  if (unsubAccounts) unsubAccounts();
  if (unsubStatuses) unsubStatuses();

  liveUid = uid;
  jobsLoadedOnce = false;
  incomesLoadedOnce = false;

  unsubJobs = onSnapshot(
    collection(db, 'users', uid, 'labor_jobs'),
    (snap) => {
      const list: LaborJob[] = [];
      snap.forEach((d) => {
        list.push({ ...(d.data() as LaborJob), id: d.id });
      });
      saveCachedLaborJobs(list);
      jobsLoadedOnce = true;
      decorateSalaryIncomeRows();
      decoratePartialTotalBadges();
      activeOverlayRefresh?.();
      void reconcileSalaryItemsWithLiveIncomes();
    },
    () => {}
  );

  unsubIncomes = onSnapshot(
    collection(db, 'users', uid, 'incomes'),
    (snap) => {
      const nextMap = new Map<string, LiveIncomeDoc>();
      snap.forEach((d) => {
        nextMap.set(d.id, { ...(d.data() as Omit<LiveIncomeDoc, 'id'>), id: d.id });
      });
      for (const [freshId] of recentlyCreatedIncomeIds.entries()) {
        if (isProtectedFreshId(freshId) && !nextMap.has(freshId) && liveIncomesMap.has(freshId)) {
          nextMap.set(freshId, liveIncomesMap.get(freshId)!);
        }
      }
      liveIncomesMap = nextMap;
      incomesLoadedOnce = true;
      decoratePartialTotalBadges();
      void reconcileSalaryItemsWithLiveIncomes();
    },
    () => {}
  );

  unsubStatuses = onSnapshot(
    collection(db, 'users', uid, 'monthly_status'),
    (snap) => {
      const nextMap = new Map<string, LiveStatusDoc>();
      snap.forEach((d) => {
        nextMap.set(d.id, { ...(d.data() as Omit<LiveStatusDoc, 'id'>), id: d.id });
      });
      liveStatusesMap = nextMap;
      void reconcileSalaryItemsWithLiveIncomes();
    },
    () => {}
  );

  unsubAccounts = onSnapshot(
    collection(db, 'users', uid, 'accounts'),
    (snap) => {
      const accs: AccountItem[] = [];
      snap.forEach((d) => {
        const data = d.data() as AccountItem;
        if (data && data.isActive !== false) {
          accs.push({ ...data, id: d.id });
        }
      });
      liveAccounts = accs;
    },
    () => {}
  );

  window.setTimeout(() => {
    void reconcileSalaryItemsWithLiveIncomes();
  }, 1600);
}

let initialized = false;

export function initSalaryBreakdownViewer() {
  if (initialized || typeof window === 'undefined' || typeof document === 'undefined') return;
  initialized = true;

  onAuthStateChanged(auth, (user) => {
    if (user?.uid) {
      if (user.uid !== liveUid) {
        attachFirestoreListeners(user.uid);
      }
    } else {
      liveUid = null;
      liveJobs = [];
      liveAccounts = [];
      liveIncomesMap.clear();
      liveStatusesMap.clear();
      if (unsubJobs) unsubJobs();
      if (unsubIncomes) unsubIncomes();
      if (unsubAccounts) unsubAccounts();
      if (unsubStatuses) unsubStatuses();
      unsubJobs = null;
      unsubIncomes = null;
      unsubAccounts = null;
      unsubStatuses = null;
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (document.getElementById(EDITOR_OVERLAY_ID)) {
        closeEditorOverlay();
      } else if (document.getElementById(OVERLAY_ID)) {
        closeBreakdownOverlay(true);
      }
    }
  });

  document.addEventListener(
    'click',
    (event) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;

      if (
        Date.now() < ghostClickBlockUntil &&
        !target.closest(
          `#${OVERLAY_ID}, #${EDITOR_OVERLAY_ID}, #sisfinz-partial-receipt-overlay, #sisfinz-salary-advance-receipt-overlay`
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      if (target.closest(`#${OVERLAY_ID}, #${EDITOR_OVERLAY_ID}`)) {
        return;
      }

      const chip = target.closest(`.${BADGE_CLASS}`) as HTMLElement | null;
      if (chip) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const company = chip.dataset.sisfinzSalaryCompany || '';
        const job = findJobByCompanyName(company);
        if (job) {
          renderSalaryBreakdownOverlay(job, detectActiveDashboardMonth());
        }
        return;
      }

      if (target.closest('button, a, input, select, textarea')) return;
      const decorated = target.closest('[data-sisfinz-salary-decorated="1"]') as HTMLElement | null;
      if (decorated) {
        const company = decorated.dataset.sisfinzSalaryCompany || '';
        const job = findJobByCompanyName(company);
        if (job) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          renderSalaryBreakdownOverlay(job, detectActiveDashboardMonth());
        }
      }
    },
    true
  );

  let rafId: number | null = null;
  const scheduleDecorate = () => {
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      decorateSalaryIncomeRows();
      decoratePartialTotalBadges();
    });
  };

  const observer = new MutationObserver(scheduleDecorate);
  observer.observe(document.body, { childList: true, subtree: true });

  window.setTimeout(() => {
    decorateSalaryIncomeRows();
    decoratePartialTotalBadges();
  }, 300);
}
