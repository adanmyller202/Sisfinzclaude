import { onAuthStateChanged } from 'firebase/auth';
import { collection, doc, onSnapshot, setDoc } from 'firebase/firestore';
import { auth, db } from '../firebase/config';
import { CurrencyCode } from '../types';
import { LaborBenefit, LaborJob, ReceivedSalaryItemEntry } from '../types/labor';
import {
  calculateMonthSalary,
  getEffectiveSalarySnapshot,
  getMonthReceivedItemsMap,
} from './laborCalculations';
import { formatCurrency } from './currency';
import { shiftMonthStr } from './finance';

const OVERLAY_ID = 'sisfinz-salary-income-sync-overlay';
const LOCAL_JOBS_PREFIX = 'sisfinz_labor_jobs_v1_';

export interface TrackedIncomeSnapshot {
  id: string;
  name: string;
  amount: number;
  notes: string;
  expectedDate: string;
  startMonth: string;
  currency: CurrencyCode;
  createdAt?: string;
  updatedAt?: string;
  laborJobId?: string;
  salaryItemId?: string;
  salaryRefMonth?: string;
  parentSalaryIncomeId?: string;
  exceptions?: Record<string, { amount?: number; notes?: string; isDeleted?: boolean }>;
}

interface SyncCandidate {
  kind: 'advance_deduction' | 'received_item';
  income: TrackedIncomeSnapshot;
  prevIncome: TrackedIncomeSnapshot;
  job: LaborJob;
  targetMonth: string;
  itemLabel: string;
  oldAmount: number;
  newAmount: number;
  oldLabel?: string;
  newLabel?: string;
  deductionBenefitId?: string;
  receivedItemId?: string;
}

let initialized = false;
let currentUid: string | null = null;
let unsubIncomes: (() => void) | null = null;
let unsubJobs: (() => void) | null = null;

let cachedJobs: LaborJob[] = [];
const prevIncomesMap = new Map<string, TrackedIncomeSnapshot>();
let initialIncomesSeeded = false;
let initialJobsSeeded = false;
let didInitialReconcile = false;
const recentlySyncedIncomeIds = new Map<string, number>();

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

function formatMonthTitle(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  if (!y || !m) return yyyyMm;
  const dt = new Date(y, m - 1, 1);
  return dt.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
}

function getEffectiveTrackedAmount(data: any, startMonth: string): number {
  const excAmt = startMonth ? data?.exceptions?.[startMonth]?.amount : undefined;
  if (excAmt !== undefined && Number.isFinite(Number(excAmt))) {
    return Math.round(Number(excAmt) * 100) / 100;
  }
  return Math.round((Number(data?.amount) || 0) * 100) / 100;
}

function toTrackedIncome(id: string, data: any): TrackedIncomeSnapshot {
  const startMonth =
    String(data?.startMonth || '').slice(0, 7) ||
    String(data?.expectedDate || '').slice(0, 7) ||
    '';
  return {
    id,
    name: String(data?.name || ''),
    amount: getEffectiveTrackedAmount(data, startMonth),
    notes: String(data?.notes || ''),
    expectedDate: String(data?.expectedDate || ''),
    startMonth,
    currency: (data?.currency || 'ARS') as CurrencyCode,
    createdAt: data?.createdAt ? String(data.createdAt) : undefined,
    updatedAt: data?.updatedAt ? String(data.updatedAt) : undefined,
    laborJobId: data?.laborJobId ? String(data.laborJobId) : undefined,
    salaryItemId: data?.salaryItemId ? String(data.salaryItemId) : undefined,
    salaryRefMonth: data?.salaryRefMonth ? String(data.salaryRefMonth) : undefined,
    parentSalaryIncomeId: data?.parentSalaryIncomeId
      ? String(data.parentSalaryIncomeId)
      : undefined,
    exceptions: data?.exceptions || undefined,
  };
}

export function markIncomeAsRecentlySynced(incomeId: string) {
  recentlySyncedIncomeIds.set(incomeId, Date.now());
}

function isRecentlySynced(incomeId: string): boolean {
  const ts = recentlySyncedIncomeIds.get(incomeId);
  if (!ts) return false;
  if (Date.now() - ts > 8000) {
    recentlySyncedIncomeIds.delete(incomeId);
    return false;
  }
  return true;
}

export function isSalaryAdvanceIncome(income: {
  id: string;
  name?: string;
  notes?: string;
}): boolean {
  if (!income?.id) return false;
  if (income.id.startsWith('inc_salary_')) return false;
  if (income.id.startsWith('inc_advance_')) return true;
  const normName = normalizeText(income.name || '');
  const normNotes = normalizeText(income.notes || '');
  if (
    normName.includes('antecipacao') ||
    normName.includes('adelanto') ||
    normName.includes('adiantamento')
  ) {
    return true;
  }
  if (
    (normNotes.includes('antecipacao') || normNotes.includes('adelanto')) &&
    !normName.startsWith('salario')
  ) {
    return true;
  }
  return false;
}

export function findMatchingLaborJobForIncome(
  income: {
    id: string;
    name?: string;
    laborJobId?: string;
    parentSalaryIncomeId?: string;
  },
  jobsPool: LaborJob[] = cachedJobs
): LaborJob | null {
  if (!jobsPool.length) return null;
  if (income.laborJobId) {
    const byId = jobsPool.find((j) => j.id === income.laborJobId);
    if (byId) return byId;
  }
  if (income.parentSalaryIncomeId) {
    const byParent = jobsPool.find(
      (j) =>
        j.linkedSalaryIncomeId === income.parentSalaryIncomeId ||
        `inc_salary_${j.id}` === income.parentSalaryIncomeId
    );
    if (byParent) return byParent;
  }
  const byHistory = jobsPool.find((j) =>
    (j.salaryAdvanceHistory || []).some((entry) => entry.id === income.id)
  );
  if (byHistory) return byHistory;

  for (const job of jobsPool) {
    for (const mOv of Object.values(job.monthOverrides || {})) {
      const recMap = mOv?.receivedItems || {};
      for (const rec of Object.values(recMap)) {
        if (
          rec.linkedIncomeId === income.id ||
          (rec.installments || []).some((inst) => inst.linkedIncomeId === income.id)
        ) {
          return job;
        }
      }
    }
  }

  const normName = normalizeText(income.name || '');
  for (const job of jobsPool) {
    const normCompany = normalizeText(job.companyName);
    if (normCompany && normName.includes(normCompany)) {
      return job;
    }
  }

  // Fallback if only 1 job exists and this is clearly a salary advance
  if (jobsPool.length === 1 && isSalaryAdvanceIncome(income)) {
    return jobsPool[0];
  }

  return null;
}

export function locateAdvanceDeductionInJob(params: {
  job: LaborJob;
  incomeId: string;
  startMonth?: string;
  referenceAmount?: number;
}): {
  targetMonth: string;
  benefitId: string;
  benefitName: string;
  currentDeductionAmount: number;
} | null {
  const { job, incomeId, startMonth, referenceAmount } = params;
  const historyMatch = (job.salaryAdvanceHistory || []).find((entry) => entry.id === incomeId);

  const candidateMonths: string[] = [];
  if (historyMatch?.month) candidateMonths.push(historyMatch.month);
  if (startMonth && /^\d{4}-\d{2}$/.test(startMonth)) {
    // Advances requested in month M often deduct from month M+1 or month M
    const nextM = shiftMonthStr(startMonth, 1);
    if (!candidateMonths.includes(nextM)) candidateMonths.push(nextM);
    if (!candidateMonths.includes(startMonth)) candidateMonths.push(startMonth);
    const prevM = shiftMonthStr(startMonth, -1);
    if (!candidateMonths.includes(prevM)) candidateMonths.push(prevM);
  }
  for (const mKey of Object.keys(job.monthOverrides || {})) {
    if (!candidateMonths.includes(mKey)) candidateMonths.push(mKey);
  }
  for (const snap of job.salaryHistory || []) {
    if (snap.effectiveFromMonth && !candidateMonths.includes(snap.effectiveFromMonth)) {
      candidateMonths.push(snap.effectiveFromMonth);
    }
  }

  // 1. Exact amount match against referenceAmount (e.g., 250.000) or historyMatch.amount
  const matchTargets = [
    ...(referenceAmount && referenceAmount > 0 ? [referenceAmount] : []),
    ...(historyMatch?.amount && historyMatch.amount > 0 ? [historyMatch.amount] : []),
  ];

  for (const amtTarget of matchTargets) {
    for (const mKey of candidateMonths) {
      const calc = calculateMonthSalary(job, mKey);
      const deductions = calc.benefits.filter((b) => b.enabled && b.isDeduction);
      const exact = deductions.find((b) => Math.abs(b.calculatedAmount - amtTarget) < 0.01);
      if (exact) {
        return {
          targetMonth: mKey,
          benefitId: exact.id,
          benefitName: exact.name,
          currentDeductionAmount: exact.calculatedAmount,
        };
      }
    }
  }

  // 2. Fallback: find an enabled deduction named Adelanto / Antecipação (or single active deduction)
  for (const mKey of candidateMonths) {
    const calc = calculateMonthSalary(job, mKey);
    const deductions = calc.benefits.filter(
      (b) => b.enabled && b.isDeduction && b.calculatedAmount > 0
    );
    const namedAdvance = deductions.find((b) => {
      const n = normalizeText(b.name);
      return n.includes('antecipacao') || n.includes('adelanto') || n.includes('adiantamento');
    });
    if (namedAdvance) {
      return {
        targetMonth: mKey,
        benefitId: namedAdvance.id,
        benefitName: namedAdvance.name,
        currentDeductionAmount: namedAdvance.calculatedAmount,
      };
    }
    if (deductions.length === 1) {
      return {
        targetMonth: mKey,
        benefitId: deductions[0].id,
        benefitName: deductions[0].name,
        currentDeductionAmount: deductions[0].calculatedAmount,
      };
    }
  }

  return null;
}

function updateLocalJobsCache(uid: string, updatedJob: LaborJob) {
  cachedJobs = cachedJobs.map((j) => (j.id === updatedJob.id ? updatedJob : j));
  try {
    const key = `${LOCAL_JOBS_PREFIX}${uid}`;
    const raw = localStorage.getItem(key);
    const list: LaborJob[] = raw ? JSON.parse(raw) : cachedJobs;
    const next = Array.isArray(list)
      ? list.map((j) => (j.id === updatedJob.id ? updatedJob : j))
      : [updatedJob];
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // ignore
  }
}

async function syncMainSalaryIncome(uid: string, updatedJob: LaborJob, targetMonth: string) {
  const calc = calculateMonthSalary(updatedJob, targetMonth);
  const incomeId = updatedJob.linkedSalaryIncomeId || `inc_salary_${updatedJob.id}`;
  const now = new Date().toISOString();

  const activeBenefits = calc.benefits.filter((b) => b.enabled);
  const lines = [
    `Básico: ${formatCurrency(calc.baseSalary, updatedJob.currency)}`,
    ...activeBenefits.map((b) => {
      const pct = b.type === 'percent' ? ` (${b.rawValue}%)` : '';
      const sign = b.isDeduction ? '-' : '+';
      return `${b.name}${pct}: ${sign}${formatCurrency(b.calculatedAmount, updatedJob.currency)}`;
    }),
  ];
  if (calc.extraAmount > 0) {
    lines.push(`Extras do mês: +${formatCurrency(calc.extraAmount, updatedJob.currency)}`);
  }
  if (calc.separatelyReceivedTotal > 0) {
    lines.push(
      `Já recebido separadamente: -${formatCurrency(calc.separatelyReceivedTotal, updatedJob.currency)}`
    );
  }

  const compositionNotes = `${updatedJob.role} • ${lines.join(' | ')}`;
  const breakdown = {
    jobId: updatedJob.id,
    companyName: updatedJob.companyName,
    role: updatedJob.role,
    currency: updatedJob.currency,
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
    separatelyReceivedTotal: calc.separatelyReceivedTotal,
    remainingToReceive: calc.remainingToReceive,
  };

  const effectiveAmount =
    calc.separatelyReceivedTotal > 0 ? calc.remainingToReceive : calc.netTotal;

  markIncomeAsRecentlySynced(incomeId);

  await setDoc(
    doc(db, 'users', uid, 'incomes', incomeId),
    sanitizePayload({
      exceptions: {
        [targetMonth]: {
          amount: effectiveAmount,
          notes: compositionNotes,
        },
      },
      salaryBreakdowns: {
        [targetMonth]: breakdown,
      },
      updatedAt: now,
    }),
    { merge: true }
  );
}

/**
 * Syncs an approved / edited salary advance amount (from Receitas) directly into the
 * matching LaborJob deduction in Salários & Benefícios AND updates the monthly salary forecast.
 * Always prioritizes the Receitas value when they differ.
 */
export async function syncAdvanceAmountToLaborJob(params: {
  uid: string;
  job: LaborJob;
  incomeId: string;
  targetMonth: string;
  deductionBenefitId: string;
  newAmount: number;
}): Promise<LaborJob> {
  const { uid, job, incomeId, targetMonth, deductionBenefitId, newAmount } = params;
  const now = new Date().toISOString();
  const updatedJob: LaborJob = JSON.parse(JSON.stringify(job));

  const prevMonthOv = updatedJob.monthOverrides?.[targetMonth] || {};

  const updateBenefitList = (list?: LaborBenefit[]) =>
    (list || []).map((b) =>
      b.id === deductionBenefitId ? { ...b, type: 'fixed' as const, value: newAmount } : b
    );

  const hasSingleMonth = (prevMonthOv.singleMonthBenefits || []).some(
    (b) => b.id === deductionBenefitId
  );
  const hasExtra = (prevMonthOv.extraBenefits || []).some(
    (b) => b.id === deductionBenefitId
  );

  updatedJob.monthOverrides = {
    ...(updatedJob.monthOverrides || {}),
    [targetMonth]: {
      ...prevMonthOv,
      benefitValueOverrides: {
        ...(prevMonthOv.benefitValueOverrides || {}),
        [deductionBenefitId]: newAmount,
      },
      benefitTypeOverrides: {
        ...(prevMonthOv.benefitTypeOverrides || {}),
        [deductionBenefitId]: 'fixed' as const,
      },
      ...(hasSingleMonth
        ? { singleMonthBenefits: updateBenefitList(prevMonthOv.singleMonthBenefits) }
        : {}),
      ...(hasExtra ? { extraBenefits: updateBenefitList(prevMonthOv.extraBenefits) } : {}),
    },
  };

  // If the deduction also lives in salaryHistory for this exact effective month, update it there too
  const activeSnap = getEffectiveSalarySnapshot(updatedJob, targetMonth);
  if (
    activeSnap &&
    activeSnap.effectiveFromMonth === targetMonth &&
    (activeSnap.benefits || []).some((b) => b.id === deductionBenefitId)
  ) {
    updatedJob.salaryHistory = (updatedJob.salaryHistory || []).map((s) =>
      s.effectiveFromMonth === activeSnap.effectiveFromMonth
        ? { ...s, benefits: updateBenefitList(s.benefits) }
        : s
    );
  }

  if (Array.isArray(updatedJob.salaryAdvanceHistory)) {
    updatedJob.salaryAdvanceHistory = updatedJob.salaryAdvanceHistory.map((entry) =>
      entry.id === incomeId ? { ...entry, amount: newAmount } : entry
    );
  }

  updatedJob.updatedAt = now;

  updateLocalJobsCache(uid, updatedJob);
  await setDoc(
    doc(db, 'users', uid, 'labor_jobs', updatedJob.id),
    sanitizePayload(updatedJob),
    { merge: true }
  );

  await syncMainSalaryIncome(uid, updatedJob, targetMonth);
  return updatedJob;
}

function findSyncCandidate(
  prevIncome: TrackedIncomeSnapshot,
  nextIncome: TrackedIncomeSnapshot
): SyncCandidate | null {
  if (nextIncome.id.startsWith('inc_salary_')) return null;

  const amountChanged = Math.abs(prevIncome.amount - nextIncome.amount) >= 0.01;
  const nameChanged = prevIncome.name.trim() !== nextIncome.name.trim();
  const notesChanged = prevIncome.notes.trim() !== nextIncome.notes.trim();

  if (!amountChanged && !nameChanged && !notesChanged) return null;

  const job =
    findMatchingLaborJobForIncome(nextIncome) || findMatchingLaborJobForIncome(prevIncome);
  if (!job) return null;

  const checkReceivedItem = (): SyncCandidate | null => {
    const monthsToSearch = new Set<string>();
    if (nextIncome.salaryRefMonth) monthsToSearch.add(nextIncome.salaryRefMonth);
    if (nextIncome.startMonth) {
      monthsToSearch.add(nextIncome.startMonth);
      monthsToSearch.add(shiftMonthStr(nextIncome.startMonth, 1));
    }
    for (const mKey of Object.keys(job.monthOverrides || {})) {
      monthsToSearch.add(mKey);
    }

    for (const mKey of monthsToSearch) {
      const recMap = getMonthReceivedItemsMap(job, mKey);
      for (const [itemId, entry] of Object.entries(recMap)) {
        const matchesDirect = entry.linkedIncomeId === nextIncome.id;
        const matchesInst = (entry.installments || []).some(
          (i) => i.linkedIncomeId === nextIncome.id
        );
        if (
          matchesDirect ||
          matchesInst ||
          (nextIncome.salaryItemId && itemId === nextIncome.salaryItemId)
        ) {
          return {
            kind: 'received_item',
            income: nextIncome,
            prevIncome,
            job,
            targetMonth: mKey,
            itemLabel: entry.itemName || nextIncome.name,
            oldAmount: prevIncome.amount,
            newAmount: nextIncome.amount,
            oldLabel: prevIncome.name,
            newLabel: nextIncome.name,
            receivedItemId: itemId,
          };
        }
      }
    }
    return null;
  };

  if (nextIncome.id.startsWith('inc_salitem_') || nextIncome.salaryItemId) {
    const recCandidate = checkReceivedItem();
    if (recCandidate) return recCandidate;
  }

  const historyMatch = (job.salaryAdvanceHistory || []).find(
    (entry) => entry.id === nextIncome.id
  );

  if (
    historyMatch ||
    isSalaryAdvanceIncome(nextIncome) ||
    isSalaryAdvanceIncome(prevIncome)
  ) {
    const located = locateAdvanceDeductionInJob({
      job,
      incomeId: nextIncome.id,
      startMonth: nextIncome.startMonth,
      referenceAmount: prevIncome.amount,
    });

    if (located) {
      if (
        Math.abs(located.currentDeductionAmount - nextIncome.amount) < 0.01 &&
        !nameChanged
      ) {
        return null;
      }
      return {
        kind: 'advance_deduction',
        income: nextIncome,
        prevIncome,
        job,
        targetMonth: located.targetMonth,
        itemLabel: located.benefitName,
        oldAmount: located.currentDeductionAmount,
        newAmount: nextIncome.amount,
        oldLabel: prevIncome.name,
        newLabel: nextIncome.name,
        deductionBenefitId: located.benefitId,
      };
    }
  }

  return checkReceivedItem();
}

async function applySyncToLaborAgenda(candidate: SyncCandidate): Promise<void> {
  const uid = currentUid || auth.currentUser?.uid;
  if (!uid) return;

  if (candidate.kind === 'advance_deduction' && candidate.deductionBenefitId) {
    await syncAdvanceAmountToLaborJob({
      uid,
      job: candidate.job,
      incomeId: candidate.income.id,
      targetMonth: candidate.targetMonth,
      deductionBenefitId: candidate.deductionBenefitId,
      newAmount: candidate.newAmount,
    });
    return;
  }

  if (candidate.kind === 'received_item' && candidate.receivedItemId) {
    const { job, targetMonth, newAmount } = candidate;
    const now = new Date().toISOString();
    const updatedJob: LaborJob = JSON.parse(JSON.stringify(job));
    const itemId = candidate.receivedItemId;
    const prevMonthOv = updatedJob.monthOverrides?.[targetMonth] || {};
    const prevRecMap = { ...(prevMonthOv.receivedItems || {}) };
    const existing: ReceivedSalaryItemEntry | undefined = prevRecMap[itemId];

    if (existing) {
      if (Array.isArray(existing.installments) && existing.installments.length > 0) {
        const nextInstallments = existing.installments.map((inst) =>
          inst.linkedIncomeId === candidate.income.id
            ? { ...inst, amount: newAmount }
            : inst
        );
        const nextTotal =
          Math.round(
            nextInstallments.reduce((sum, i) => sum + (Number(i.amount) || 0), 0) * 100
          ) / 100;
        prevRecMap[itemId] = {
          ...existing,
          amount: nextTotal,
          installments: nextInstallments,
        };
      } else {
        prevRecMap[itemId] = {
          ...existing,
          amount: newAmount,
        };
      }

      updatedJob.monthOverrides = {
        ...(updatedJob.monthOverrides || {}),
        [targetMonth]: {
          ...prevMonthOv,
          receivedItems: prevRecMap,
        },
      };
      updatedJob.updatedAt = now;

      updateLocalJobsCache(uid, updatedJob);
      await setDoc(
        doc(db, 'users', uid, 'labor_jobs', updatedJob.id),
        sanitizePayload(updatedJob),
        { merge: true }
      );
      await syncMainSalaryIncome(uid, updatedJob, targetMonth);
    }
  }
}

/**
 * Automatic priority reconciliation on startup:
 * If a salary advance income in Receitas was edited (e.g. changed from 250.000 to 180.000)
 * and the corresponding deduction in Jornada Laboral (Salários e Benefícios) still holds the old value,
 * prioritize the Receitas value and sync Jornada Laboral + monthly salary automatically.
 */
async function reconcileExistingAdvanceMismatches() {
  if (didInitialReconcile || !initialIncomesSeeded || !initialJobsSeeded) return;
  const uid = currentUid || auth.currentUser?.uid;
  if (!uid || !cachedJobs.length) return;
  didInitialReconcile = true;

  for (const income of prevIncomesMap.values()) {
    if (!isSalaryAdvanceIncome(income) || income.amount <= 0) continue;

    const job = findMatchingLaborJobForIncome(income, cachedJobs);
    if (!job) continue;

    const historyMatch = (job.salaryAdvanceHistory || []).find((h) => h.id === income.id);
    const wasIncomeEditedAfterCreation =
      Boolean(income.updatedAt && income.createdAt && income.updatedAt !== income.createdAt) ||
      Boolean(historyMatch && Math.abs(historyMatch.amount - income.amount) >= 0.01);

    if (!wasIncomeEditedAfterCreation) continue;

    const located = locateAdvanceDeductionInJob({
      job,
      incomeId: income.id,
      startMonth: income.startMonth,
      referenceAmount: historyMatch?.amount,
    });
    if (!located) continue;

    // If Labor Agenda has a different value than Receitas, prioritize Receitas!
    if (Math.abs(located.currentDeductionAmount - income.amount) >= 0.01) {
      try {
        await syncAdvanceAmountToLaborJob({
          uid,
          job,
          incomeId: income.id,
          targetMonth: located.targetMonth,
          deductionBenefitId: located.benefitId,
          newAmount: income.amount,
        });
      } catch (err) {
        console.warn('[salaryIncomeSyncPrompt] Initial advance reconciliation failed:', err);
      }
    }
  }
}

function showSyncToast(message: string) {
  const existing = document.getElementById('sisfinz-salary-sync-toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.id = 'sisfinz-salary-sync-toast';
  toast.style.cssText =
    'position:fixed;top:max(16px,env(safe-area-inset-top,16px));left:50%;transform:translateX(-50%);z-index:10095;max-width:92vw;padding:12px 18px;border-radius:16px;background:linear-gradient(135deg,#059669,#0d9488);color:#ffffff;font-size:12px;font-weight:800;box-shadow:0 16px 40px rgba(5,150,105,0.35);display:flex;align-items:center;gap:8px;font-family:inherit;';
  toast.innerHTML = `<span>✓</span><span>${escapeHtml(message)}</span>`;
  document.body.appendChild(toast);

  window.setTimeout(() => {
    toast.style.transition = 'opacity 250ms ease, transform 250ms ease';
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(-50%) translateY(-8px)';
    window.setTimeout(() => toast.remove(), 260);
  }, 3200);
}

function closeSyncModal() {
  const existing = document.getElementById(OVERLAY_ID);
  if (existing) existing.remove();
}

function openSyncConfirmModal(candidate: SyncCandidate) {
  closeSyncModal();

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:10085;display:flex;align-items:flex-end;justify-content:center;padding:0;background:rgba(15,23,42,0.58);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);overflow:hidden;overscroll-behavior:contain;';

  const card = document.createElement('div');
  card.style.cssText =
    'width:100%;max-width:min(100vw,440px);background:#ffffff;border-radius:28px 28px 0 0;box-shadow:0 28px 70px rgba(15,23,42,0.34);border:1px solid #a7f3d0;overflow:hidden;font-family:inherit;box-sizing:border-box;';

  if (window.innerWidth >= 640) {
    overlay.style.alignItems = 'center';
    overlay.style.padding = '16px';
    card.style.borderRadius = '28px';
  }

  const currency = candidate.job.currency || candidate.income.currency || 'ARS';
  const monthLabel = formatMonthTitle(candidate.targetMonth);
  const oldValStr = formatCurrency(candidate.oldAmount, currency);
  const newValStr = formatCurrency(candidate.newAmount, currency);

  const kindLabel =
    candidate.kind === 'advance_deduction'
      ? 'Desconto / Antecipação no Salário'
      : 'Item da Composição Salarial';

  let isSaving = false;

  const render = () => {
    card.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;background:linear-gradient(135deg,#059669,#0d9488);color:#ffffff;">
        <div style="min-width:0;">
          <div style="font-size:10px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#a7f3d0;">
            Jornada Laboral • Salários
          </div>
          <div style="font-size:15px;font-weight:900;margin-top:2px;">
            Atualizar também nos Salários?
          </div>
        </div>
        <button type="button" data-sync-no style="width:32px;height:32px;border-radius:10px;border:none;background:rgba(255,255,255,0.2);color:#ffffff;font-size:16px;font-weight:900;cursor:pointer;flex-shrink:0;">✕</button>
      </div>

      <div style="padding:18px 20px 22px;display:flex;flex-direction:column;gap:14px;box-sizing:border-box;">
        <div style="font-size:12.5px;font-weight:700;color:#334155;line-height:1.45;">
          Detectamos que você alterou uma receita integrada à aba de <strong>Salários da Jornada Laboral</strong>. Deseja atualizar esse valor lá também (e recalcular o salário previsto em todas as telas)?
        </div>

        <div style="padding:13px 15px;border-radius:18px;background:#ecfdf5;border:1px solid #a7f3d0;display:flex;flex-direction:column;gap:7px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span style="font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:0.05em;color:#047857;">
              ${escapeHtml(candidate.job.companyName)} • <span style="text-transform:capitalize;">${escapeHtml(monthLabel)}</span>
            </span>
            <span style="font-size:9.5px;font-weight:900;background:#ffffff;border:1px solid #a7f3d0;color:#065f46;padding:2px 7px;border-radius:9999px;">
              ${escapeHtml(kindLabel)}
            </span>
          </div>

          <div style="font-size:13px;font-weight:900;color:#0f172a;">
            ${escapeHtml(candidate.itemLabel)}
          </div>

          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:6px;border-top:1px dashed #6ee7b7;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">
            <span style="font-size:12px;font-weight:700;color:#94a3b8;text-decoration:line-through;">
              ${escapeHtml(oldValStr)}
            </span>
            <span style="font-size:12px;font-weight:900;color:#059669;">→</span>
            <span style="font-size:15px;font-weight:900;color:#047857;">
              ${escapeHtml(newValStr)}
            </span>
          </div>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;margin-top:2px;">
          <button type="button" data-sync-yes ${isSaving ? 'disabled' : ''} style="width:100%;padding:13px 16px;border-radius:16px;border:none;background:linear-gradient(135deg,#059669,#0d9488);color:#ffffff;font-size:12px;font-weight:900;letter-spacing:0.04em;text-transform:uppercase;cursor:pointer;box-shadow:0 8px 20px rgba(5,150,105,0.28);">
            ${isSaving ? 'Atualizando...' : '✓ Sim, alterar na Jornada Laboral'}
          </button>
          <button type="button" data-sync-no ${isSaving ? 'disabled' : ''} style="width:100%;padding:12px 16px;border-radius:16px;border:1px solid #e2e8f0;background:#ffffff;color:#475569;font-size:12px;font-weight:800;cursor:pointer;">
            Não, alterar somente na Receita
          </button>
        </div>
      </div>
    `;

    card.querySelectorAll('[data-sync-no]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!isSaving) closeSyncModal();
      });
    });

    card.querySelector('[data-sync-yes]')?.addEventListener('click', async () => {
      if (isSaving) return;
      isSaving = true;
      render();
      try {
        await applySyncToLaborAgenda(candidate);
        closeSyncModal();
        showSyncToast(
          `${candidate.itemLabel} atualizado para ${newValStr} na Jornada Laboral!`
        );
      } catch (err) {
        console.warn('[salaryIncomeSyncPrompt] Failed to sync to Labor Agenda:', err);
        isSaving = false;
        render();
      }
    });
  };

  render();
  overlay.appendChild(card);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && !isSaving) closeSyncModal();
  });
  document.body.appendChild(overlay);
}

function attachListenersForUser(uid: string) {
  if (unsubIncomes) unsubIncomes();
  if (unsubJobs) unsubJobs();
  prevIncomesMap.clear();
  cachedJobs = [];
  initialIncomesSeeded = false;
  initialJobsSeeded = false;
  didInitialReconcile = false;
  currentUid = uid;

  unsubJobs = onSnapshot(
    collection(db, 'users', uid, 'labor_jobs'),
    (snap) => {
      const list: LaborJob[] = [];
      snap.forEach((docSnap) => {
        list.push({ ...(docSnap.data() as LaborJob), id: docSnap.id });
      });
      cachedJobs = list;
      initialJobsSeeded = true;
      void reconcileExistingAdvanceMismatches();
    },
    () => {}
  );

  unsubIncomes = onSnapshot(
    collection(db, 'users', uid, 'incomes'),
    (snap) => {
      if (!initialIncomesSeeded) {
        snap.forEach((docSnap) => {
          prevIncomesMap.set(docSnap.id, toTrackedIncome(docSnap.id, docSnap.data()));
        });
        initialIncomesSeeded = true;
        void reconcileExistingAdvanceMismatches();
        return;
      }

      for (const change of snap.docChanges()) {
        const id = change.doc.id;
        if (change.type === 'removed') {
          prevIncomesMap.delete(id);
          continue;
        }

        const nextIncome = toTrackedIncome(id, change.doc.data());
        const prevIncome = prevIncomesMap.get(id);
        prevIncomesMap.set(id, nextIncome);

        if (change.type !== 'modified' || !prevIncome) continue;
        if (isRecentlySynced(id)) continue;

        const candidate = findSyncCandidate(prevIncome, nextIncome);
        if (candidate) {
          // For salary advances edited directly in Receitas, prioritize Receitas immediately
          // and notify with a confirmation toast (or modal for other salary items)
          if (candidate.kind === 'advance_deduction' && candidate.deductionBenefitId) {
            void (async () => {
              try {
                await applySyncToLaborAgenda(candidate);
                const newValStr = formatCurrency(
                  candidate.newAmount,
                  candidate.job.currency || candidate.income.currency || 'ARS'
                );
                showSyncToast(
                  `${candidate.itemLabel} atualizado para -${newValStr} em Salários & Benefícios!`
                );
              } catch {
                openSyncConfirmModal(candidate);
              }
            })();
          } else {
            openSyncConfirmModal(candidate);
          }
        }
      }
    },
    () => {}
  );
}

export function initSalaryIncomeSyncPrompt() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  onAuthStateChanged(auth, (user) => {
    if (user?.uid) {
      if (user.uid !== currentUid) {
        attachListenersForUser(user.uid);
      }
    } else {
      currentUid = null;
      if (unsubIncomes) unsubIncomes();
      if (unsubJobs) unsubJobs();
      unsubIncomes = null;
      unsubJobs = null;
      prevIncomesMap.clear();
      cachedJobs = [];
      initialIncomesSeeded = false;
      initialJobsSeeded = false;
      didInitialReconcile = false;
    }
  });
}
