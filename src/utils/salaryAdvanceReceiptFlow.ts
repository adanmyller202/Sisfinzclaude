import { onAuthStateChanged } from 'firebase/auth';
import { collection, doc, onSnapshot, runTransaction } from 'firebase/firestore';
import { auth, db } from '../firebase/config';
import { AccountItem, CurrencyCode } from '../types';
import { LaborJob } from '../types/labor';
import { formatCurrency } from './currency';
import { getCurrentMonthStr } from './finance';
import { formatLocalDateYYYYMMDD } from './laborCalculations';
import {
  findMatchingLaborJobForIncome,
  isSalaryAdvanceIncome,
  locateAdvanceDeductionInJob,
  markIncomeAsRecentlySynced,
  syncAdvanceAmountToLaborJob,
} from './salaryIncomeSyncPrompt';

const OVERLAY_ID = 'sisfinz-salary-advance-receipt-overlay';
const STYLE_ID = 'sisfinz-salary-advance-receipt-styles';

interface AdvanceIncomeRecord {
  id: string;
  name: string;
  amount: number;
  currency?: CurrencyCode;
  category?: string;
  expectedDate?: string;
  startMonth?: string;
  accountId?: string;
  notes?: string;
  laborJobId?: string;
  exceptions?: Record<string, { amount?: number; notes?: string; isDeleted?: boolean }>;
}

interface StatusRecordLite {
  id: string;
  itemId: string;
  itemType: 'bill' | 'income';
  month: string;
  isCompleted: boolean;
}

let initialized = false;
let currentUid: string | null = null;
let unsubs: Array<() => void> = [];

let liveIncomes: AdvanceIncomeRecord[] = [];
let liveAccounts: AccountItem[] = [];
let liveJobs: LaborJob[] = [];
let liveStatuses: StatusRecordLite[] = [];

const promptedDueAdvanceIds = new Set<string>();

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

function injectStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    @keyframes sfAdvFadeIn { from { opacity: 0; } to { opacity: 1; } }
    @keyframes sfAdvSlideUp {
      from { opacity: 0; transform: translateY(28px) scale(0.96); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes sfAdvPopIn {
      from { opacity: 0; transform: scale(0.92) translateY(10px); }
      to { opacity: 1; transform: scale(1) translateY(0); }
    }
    @keyframes sfAdvPulseRing {
      0%, 100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.25); }
      50% { box-shadow: 0 0 0 8px rgba(16, 185, 129, 0); }
    }
    .sf-adv-overlay { animation: sfAdvFadeIn 180ms ease-out; }
    .sf-adv-card { animation: sfAdvSlideUp 280ms cubic-bezier(0.22, 1, 0.36, 1); }
    .sf-adv-step { animation: sfAdvPopIn 220ms cubic-bezier(0.22, 1, 0.36, 1); }
    .sf-adv-choice {
      transition: transform 150ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 180ms ease, border-color 180ms ease;
    }
    .sf-adv-choice:hover { transform: translateY(-2px); }
    .sf-adv-choice:active { transform: scale(0.98); }
    .sf-adv-numbox:focus-within {
      border-color: #059669 !important;
      animation: sfAdvPulseRing 1.8s infinite;
    }
  `;
  document.head.appendChild(style);
}

function showToast(message: string) {
  const existing = document.getElementById('sisfinz-adv-receipt-toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.id = 'sisfinz-adv-receipt-toast';
  toast.style.cssText =
    'position:fixed;top:max(16px,env(safe-area-inset-top,16px));left:50%;transform:translateX(-50%);z-index:10098;max-width:92vw;padding:12px 18px;border-radius:16px;background:linear-gradient(135deg,#059669,#0d9488);color:#ffffff;font-size:12px;font-weight:800;box-shadow:0 16px 40px rgba(5,150,105,0.35);display:flex;align-items:center;gap:8px;font-family:inherit;';
  toast.innerHTML = `<span>✓</span><span>${escapeHtml(message)}</span>`;
  document.body.appendChild(toast);

  window.setTimeout(() => {
    toast.style.transition = 'opacity 240ms ease, transform 240ms ease';
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(-50%) translateY(-8px)';
    window.setTimeout(() => toast.remove(), 250);
  }, 3400);
}

function closeAdvanceOverlay() {
  const existing = document.getElementById(OVERLAY_ID);
  if (existing) existing.remove();
}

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

function detectActiveDashboardMonth(): string {
  try {
    const candidates = document.querySelectorAll(
      'header, main button, main h2, main span, [aria-current="true"]'
    );
    const regex =
      /\b(janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|enero|febrero|marzo|mayo|junio|julio|septiembre|octubre|noviembre|diciembre|january|february|march|april|may|june|july|august|september|october|november|december|jan|fev|feb|mar|abr|apr|mai|jun|jul|ago|aug|set|sep|out|oct|nov|dez|dic|dec)\.?\s*(?:de\s*)?(20\d{2})\b/i;

    for (const el of Array.from(candidates)) {
      if ((el as HTMLElement).closest(`#${OVERLAY_ID}`)) continue;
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

function getEffectiveIncomeAmount(inc: AdvanceIncomeRecord, month: string): number {
  const excAmt = inc.exceptions?.[month]?.amount;
  if (excAmt !== undefined && Number.isFinite(Number(excAmt))) {
    return Math.round(Number(excAmt) * 100) / 100;
  }
  return Math.round((Number(inc.amount) || 0) * 100) / 100;
}

function findIncomeCardRow(btn: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = btn.parentElement;
  let depth = 0;
  while (node && depth < 7) {
    if (node.querySelector('h4') && (node.className || '').includes('rounded')) {
      return node;
    }
    node = node.parentElement;
    depth++;
  }
  return btn.parentElement?.parentElement || null;
}

function isCheckIconButton(btn: HTMLButtonElement): boolean {
  const cls = btn.className || '';
  const txt = (btn.textContent || '').trim();
  if (txt.length > 0) return false;
  if (!btn.querySelector('svg')) return false;
  if (!cls.includes('w-9') || !cls.includes('h-9')) return false;
  if (cls.includes('text-rose-500') || cls.includes('bg-rose-500/10')) return false;
  const svg = btn.querySelector('svg');
  const svgCls = (svg?.getAttribute('class') || '').toLowerCase();
  if (svgCls.includes('trash')) return false;
  return true;
}

function matchAdvanceIncomeFromRow(rowEl: HTMLElement): AdvanceIncomeRecord | null {
  const h4Text = (rowEl.querySelector('h4')?.textContent || '').trim().toLowerCase();
  const rowText = (rowEl.textContent || '').trim().toLowerCase();

  const advancePool = liveIncomes.filter((inc) => isSalaryAdvanceIncome(inc));
  if (!advancePool.length) return null;

  const sorted = [...advancePool].sort(
    (a, b) => (b.name?.length || 0) - (a.name?.length || 0)
  );

  if (h4Text) {
    const exact = sorted.find((inc) => inc.name.trim().toLowerCase() === h4Text);
    if (exact) return exact;
    const partial = sorted.find(
      (inc) =>
        inc.name.trim().toLowerCase().includes(h4Text) ||
        h4Text.includes(inc.name.trim().toLowerCase())
    );
    if (partial) return partial;
  }

  return (
    sorted.find((inc) => inc.name && rowText.includes(inc.name.trim().toLowerCase())) ||
    null
  );
}

function formatShortDateBR(yyyyMmDd?: string): string {
  if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return yyyyMmDd || '';
  const [, m, d] = yyyyMmDd.split('-');
  return `${d}/${m}`;
}

/**
 * Atomically marks a salary advance income as received with `approvedAmount`:
 * - Updates the income's `amount` (and month exception if present) to `approvedAmount`
 * - Credits `approvedAmount` to the selected account (with idempotency guard)
 * - Marks `monthly_status` as received/completed
 * - Prioritizes `approvedAmount` in Jornada Laboral (Salários & Benefícios) and updates the monthly salary forecast
 */
async function confirmSalaryAdvanceReceipt(params: {
  income: AdvanceIncomeRecord;
  activeMonth: string;
  originalAmount: number;
  approvedAmount: number;
  accountId?: string;
}): Promise<void> {
  const { income, activeMonth, originalAmount, approvedAmount, accountId } = params;
  const uid = currentUid || auth.currentUser?.uid;
  if (!uid || approvedAmount <= 0) return;

  const now = new Date().toISOString();
  const todayStr = formatLocalDateYYYYMMDD(new Date());
  const selectedAcc =
    liveAccounts.find((a) => a.id === accountId) ||
    liveAccounts.find((a) => a.id === income.accountId) ||
    liveAccounts[0];
  const effectiveCurrency: CurrencyCode =
    selectedAcc?.currency || income.currency || 'ARS';

  const incomeRef = doc(db, 'users', uid, 'incomes', income.id);
  const statusId = `income_${income.id}_${activeMonth}`;
  const statusRef = doc(db, 'users', uid, 'monthly_status', statusId);
  const accountRef = selectedAcc
    ? doc(db, 'users', uid, 'accounts', selectedAcc.id)
    : null;

  const isReduced = Math.abs(approvedAmount - originalAmount) >= 0.01;
  const updatedNotes = isReduced
    ? [
        (income.notes || '').replace(/\s*\|\s*Valor aprovado:.*$/i, '').trim(),
        `Valor aprovado: ${formatCurrency(approvedAmount, effectiveCurrency)} (solicitado: ${formatCurrency(originalAmount, effectiveCurrency)})`,
      ]
        .filter(Boolean)
        .join(' | ')
    : income.notes || '';

  markIncomeAsRecentlySynced(income.id);

  let creditedNow = false;
  let newBalance: number | null = null;

  await runTransaction(db, async (transaction) => {
    const statusSnap = await transaction.get(statusRef);
    const alreadyCompleted = Boolean(
      statusSnap.exists() && statusSnap.data()?.isCompleted
    );

    if (accountRef && !alreadyCompleted) {
      const accSnap = await transaction.get(accountRef);
      if (accSnap.exists()) {
        const data = accSnap.data();
        const cur = Number(data.currentBalance ?? data.initialBalance ?? 0) || 0;
        newBalance = Math.round((cur + approvedAmount) * 100) / 100;
        creditedNow = true;
      }
    }

    // 1. Update income amount (and month exception if one exists)
    const incomePatch: Record<string, any> = {
      amount: approvedAmount,
      notes: updatedNotes,
      accountId: selectedAcc?.id || income.accountId || undefined,
      updatedAt: now,
    };
    if (income.exceptions?.[activeMonth]) {
      incomePatch.exceptions = {
        ...income.exceptions,
        [activeMonth]: {
          ...income.exceptions[activeMonth],
          amount: approvedAmount,
          notes: updatedNotes,
        },
      };
    }
    transaction.set(incomeRef, sanitizePayload(incomePatch), { merge: true });

    // 2. Mark monthly_status as received/completed
    transaction.set(
      statusRef,
      sanitizePayload({
        id: statusId,
        itemId: income.id,
        itemType: 'income',
        month: activeMonth,
        status: 'received',
        isCompleted: true,
        completedAt: now,
        paidDate: todayStr,
        accountId: selectedAcc?.id || income.accountId || undefined,
        amount: approvedAmount,
        expectedDate: income.expectedDate || todayStr,
        updatedAt: now,
      }),
      { merge: true }
    );

    // 3. Credit account balance atomically
    if (accountRef && creditedNow && newBalance !== null) {
      transaction.update(accountRef, {
        currentBalance: newBalance,
        updatedAt: now,
      });
    }
  });

  // Update localStorage account cache so UI reflects immediately
  if (creditedNow && selectedAcc && newBalance !== null) {
    try {
      const updatedAccs = liveAccounts.map((a) =>
        a.id === selectedAcc.id
          ? { ...a, currentBalance: newBalance!, updatedAt: now }
          : a
      );
      localStorage.setItem(`mc_acc_${uid}_accounts`, JSON.stringify(updatedAccs));
      localStorage.setItem('mc_acc_last_accounts', JSON.stringify(updatedAccs));
    } catch {
      // ignore
    }
  }

  // 4. Prioritize Receitas value in Jornada Laboral (Salários & Benefícios)
  const linkedJob = findMatchingLaborJobForIncome(income, liveJobs);
  if (linkedJob) {
    const located = locateAdvanceDeductionInJob({
      job: linkedJob,
      incomeId: income.id,
      startMonth: income.startMonth || activeMonth,
      referenceAmount: originalAmount,
    });
    if (
      located &&
      Math.abs(located.currentDeductionAmount - approvedAmount) >= 0.01
    ) {
      await syncAdvanceAmountToLaborJob({
        uid,
        job: linkedJob,
        incomeId: income.id,
        targetMonth: located.targetMonth,
        deductionBenefitId: located.benefitId,
        newAmount: approvedAmount,
      });
    }
  }
}

function openSalaryAdvanceReceiptModal(params: {
  originalButton?: HTMLButtonElement;
  income: AdvanceIncomeRecord;
  activeMonth: string;
  isDueDateBanner?: boolean;
}) {
  injectStyles();
  closeAdvanceOverlay();

  const { originalButton, income, activeMonth, isDueDateBanner } = params;
  const originalAmount = getEffectiveIncomeAmount(income, activeMonth);
  if (originalAmount <= 0) return;

  const linkedJob = findMatchingLaborJobForIncome(income, liveJobs);
  const currency: CurrencyCode =
    linkedJob?.currency ||
    liveAccounts.find((a) => a.id === income.accountId)?.currency ||
    income.currency ||
    'ARS';

  let step: 'choose' | 'lower_amount' = 'choose';
  let inputStr = '';
  let selectedAccountId =
    income.accountId || linkedJob?.defaultAccountId || liveAccounts[0]?.id || '';
  let isSaving = false;

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.className = 'sf-adv-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:10090;display:flex;align-items:flex-end;justify-content:center;padding:0;background:rgba(15,23,42,0.58);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);overflow:hidden;overscroll-behavior:contain;touch-action:none;';

  const card = document.createElement('div');
  card.className = 'sf-adv-card';
  card.style.cssText =
    'width:100%;max-width:min(100vw,440px);max-height:90dvh;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;background:#ffffff;border-radius:28px 28px 0 0;box-shadow:0 28px 70px rgba(15,23,42,0.34);border:1px solid #a7f3d0;font-family:inherit;';

  if (window.innerWidth >= 640) {
    overlay.style.alignItems = 'center';
    overlay.style.padding = '16px';
    card.style.borderRadius = '28px';
  }

  const getParsedInput = (): number => {
    const cleaned = inputStr.replace(/\s+/g, '').replace(',', '.');
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.round(num * 100) / 100;
  };

  const render = () => {
    const origFormatted = formatCurrency(originalAmount, currency);

    if (step === 'choose') {
      const dueBadge = isDueDateBanner
        ? `<div style="display:inline-flex;align-items:center;gap:5px;background:rgba(255,255,255,0.2);padding:3px 10px;border-radius:9999px;font-size:10px;font-weight:900;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:6px;">📅 Data Agendada Chegou (${escapeHtml(formatShortDateBR(income.expectedDate))})</div>`
        : `<div style="display:inline-flex;align-items:center;gap:5px;background:rgba(255,255,255,0.2);padding:3px 10px;border-radius:9999px;font-size:10px;font-weight:900;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:6px;">💸 Antecipação de Salário</div>`;

      card.innerHTML = `
        <div style="padding:18px 20px;background:linear-gradient(135deg,#059669 0%,#0d9488 100%);color:#ffffff;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-shrink:0;">
          <div style="min-width:0;">
            ${dueBadge}
            <div style="font-size:15.5px;font-weight:900;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ${escapeHtml(income.name)}
            </div>
            <div style="font-size:13px;font-weight:800;color:#d1fae5;margin-top:3px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">
              Valor solicitado: ${escapeHtml(origFormatted)}
            </div>
          </div>
          <button type="button" data-adv-close style="width:34px;height:34px;border-radius:12px;border:none;background:rgba(255,255,255,0.2);color:#ffffff;font-size:17px;font-weight:900;cursor:pointer;flex-shrink:0;">✕</button>
        </div>

        <div class="sf-adv-step" style="padding:18px 20px 22px;display:flex;flex-direction:column;gap:12px;overflow-y:auto;overflow-x:hidden;touch-action:pan-y;box-sizing:border-box;">
          <div style="font-size:12px;font-weight:700;color:#475569;text-align:center;">
            Como a empresa depositou sua antecipação de salário?
          </div>

          <!-- Option 1: Total -->
          <button type="button" data-adv-total ${isSaving ? 'disabled' : ''} class="sf-adv-choice" style="width:100%;text-align:left;padding:16px;border-radius:20px;border:2px solid #a7f3d0;background:linear-gradient(135deg,#ecfdf5 0%,#d1fae5 100%);cursor:pointer;display:flex;align-items:center;gap:14px;box-shadow:0 6px 18px rgba(5,150,105,0.12);box-sizing:border-box;">
            <div style="width:46px;height:46px;border-radius:16px;background:linear-gradient(135deg,#10b981,#059669);color:#ffffff;display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 6px 14px rgba(5,150,105,0.3);">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>
            </div>
            <div style="min-width:0;flex:1;">
              <div style="font-size:13.5px;font-weight:900;color:#064e3b;line-height:1.25;">
                ${isSaving ? 'Registrando...' : 'Marcar antecipação de salário recebida como total'}
              </div>
              <div style="font-size:11px;font-weight:600;color:#047857;margin-top:3px;line-height:1.35;">
                Credita os ${escapeHtml(origFormatted)} inteiros na sua conta e mantém -${escapeHtml(origFormatted)} no salário.
              </div>
            </div>
          </button>

          <!-- Option 2: Lower Approved Amount -->
          <button type="button" data-adv-lower ${isSaving ? 'disabled' : ''} class="sf-adv-choice" style="width:100%;text-align:left;padding:16px;border-radius:20px;border:2px solid #fed7aa;background:linear-gradient(135deg,#fffbeb 0%,#ffedd5 100%);cursor:pointer;display:flex;align-items:center;gap:14px;box-shadow:0 6px 18px rgba(245,158,11,0.14);box-sizing:border-box;">
            <div style="width:46px;height:46px;border-radius:16px;background:linear-gradient(135deg,#f59e0b,#ea580c);color:#ffffff;display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 6px 14px rgba(234,88,12,0.3);">
              <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
            </div>
            <div style="min-width:0;flex:1;">
              <div style="font-size:13.5px;font-weight:900;color:#7c2d12;line-height:1.25;">
                A empresa aprovou um valor menor?
              </div>
              <div style="font-size:11px;font-weight:600;color:#c2410c;margin-top:3px;line-height:1.35;">
                Informe o valor real recebido: atualiza a receita, o saldo da conta e o desconto em Salários & Benefícios.
              </div>
            </div>
          </button>

          <button type="button" data-adv-close style="width:100%;padding:11px;border-radius:14px;border:1px solid #e2e8f0;background:#ffffff;color:#64748b;font-size:12px;font-weight:800;cursor:pointer;margin-top:2px;">
            ${isDueDateBanner ? 'Ainda não recebi' : 'Cancelar'}
          </button>
        </div>
      `;

      card.querySelectorAll('[data-adv-close]').forEach((b) =>
        b.addEventListener('click', () => !isSaving && closeAdvanceOverlay())
      );

      card.querySelector('[data-adv-total]')?.addEventListener('click', async () => {
        if (isSaving) return;
        if (originalButton) {
          closeAdvanceOverlay();
          originalButton.dataset.bypassAdvanceCheck = '1';
          originalButton.dataset.bypassPartialCheck = '1';
          originalButton.click();
          window.setTimeout(() => {
            delete originalButton.dataset.bypassAdvanceCheck;
            delete originalButton.dataset.bypassPartialCheck;
          }, 350);
          return;
        }

        // Triggered from scheduled-date prompt without a DOM button
        isSaving = true;
        render();
        try {
          await confirmSalaryAdvanceReceipt({
            income,
            activeMonth,
            originalAmount,
            approvedAmount: originalAmount,
            accountId: selectedAccountId,
          });
          closeAdvanceOverlay();
          showToast(`Antecipação de ${origFormatted} creditada na conta!`);
        } catch (err) {
          console.warn('[salaryAdvanceReceiptFlow] Total credit failed:', err);
          isSaving = false;
          render();
        }
      });

      card.querySelector('[data-adv-lower]')?.addEventListener('click', () => {
        step = 'lower_amount';
        inputStr = '';
        render();
        window.setTimeout(() => {
          const inp = card.querySelector<HTMLInputElement>('[data-adv-input]');
          inp?.focus();
        }, 60);
      });
      return;
    }

    // Step 2: Interactive Animated Numeric Box for Lower Approved Amount
    const entered = getParsedInput();
    const diffBackToSalary = Math.max(0, Math.round((originalAmount - entered) * 100) / 100);
    const isValid = entered > 0 && entered < originalAmount;

    const accOptionsHtml =
      liveAccounts.length > 0
        ? liveAccounts
            .map(
              (a) =>
                `<option value="${escapeHtml(a.id)}" ${
                  a.id === selectedAccountId ? 'selected' : ''
                }>${escapeHtml(a.name)} (${escapeHtml(a.currency)})</option>`
            )
            .join('')
        : `<option value="">Conta padrão</option>`;

    card.innerHTML = `
      <div style="padding:17px 20px;background:linear-gradient(135deg,#f59e0b 0%,#ea580c 100%);color:#ffffff;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-shrink:0;">
        <div style="min-width:0;">
          <div style="font-size:10px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#fef3c7;">
            Valor Aprovado pela Empresa
          </div>
          <div style="font-size:15px;font-weight:900;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
            ${escapeHtml(income.name)}
          </div>
        </div>
        <button type="button" data-adv-close style="width:34px;height:34px;border-radius:12px;border:none;background:rgba(255,255,255,0.2);color:#ffffff;font-size:17px;font-weight:900;cursor:pointer;flex-shrink:0;">✕</button>
      </div>

      <div class="sf-adv-step" style="padding:18px 20px 22px;display:flex;flex-direction:column;gap:13px;overflow-y:auto;overflow-x:hidden;touch-action:pan-y;box-sizing:border-box;">
        <div style="text-align:center;">
          <div style="font-size:13px;font-weight:900;color:#0f172a;line-height:1.35;">
            Qual o valor real que você recebeu da antecipação do seu salário?
          </div>
          <div style="font-size:11px;font-weight:700;color:#64748b;margin-top:3px;">
            Solicitado originalmente: <strong style="color:#0f172a;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(origFormatted)}</strong>
          </div>
        </div>

        <!-- Animated Numeric Input Box -->
        <div class="sf-adv-numbox" style="display:flex;align-items:center;gap:8px;padding:12px 16px;border-radius:20px;border:2px solid #fdba74;background:linear-gradient(180deg,#fffbeb 0%,#ffffff 100%);transition:border-color 200ms ease,box-shadow 200ms ease;">
          <span style="font-size:18px;font-weight:900;color:#ea580c;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">
            ${currency === 'BRL' ? 'R$' : currency === 'EUR' ? '€' : '$'}
          </span>
          <input
            type="number"
            inputmode="decimal"
            step="any"
            data-adv-input
            value="${escapeHtml(inputStr)}"
            placeholder="${Math.round(originalAmount * 0.7)}"
            style="width:100%;border:none;background:transparent;outline:none;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:24px;font-weight:900;color:#0f172a;letter-spacing:-0.02em;"
          />
        </div>

        <!-- Quick Percentage Chips -->
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;">
          ${[80, 75, 60, 50]
            .map(
              (pct) =>
                `<button type="button" data-adv-pct="${pct}" style="padding:7px 4px;border-radius:11px;border:1px solid #fed7aa;background:#fff7ed;color:#c2410c;font-size:11px;font-weight:900;cursor:pointer;">${pct}%</button>`
            )
            .join('')}
        </div>

        <!-- Account Selector -->
        <div>
          <label style="display:block;font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;margin-bottom:4px;">
            Conta que recebeu o valor
          </label>
          <select data-adv-acc style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:12px;border:1px solid #cbd5e1;background:#f8fafc;font-size:13px;font-weight:800;color:#0f172a;">
            ${accOptionsHtml}
          </select>
        </div>

        <!-- Live Impact Preview Card -->
        <div style="padding:13px 14px;border-radius:18px;background:#ecfdf5;border:1px solid #a7f3d0;display:flex;flex-direction:column;gap:6px;">
          <div style="font-size:9.5px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:#047857;">
            Sincronização Automática (Prioridade: Receitas)
          </div>
          <div style="display:flex;justify-content:space-between;font-size:11.5px;font-weight:800;color:#065f46;">
            <span>Entra na conta & receita:</span>
            <span data-adv-prev-in style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">+${escapeHtml(formatCurrency(entered, currency))}</span>
          </div>
          <div style="display:flex;justify-content:space-between;font-size:11.5px;font-weight:800;color:#be123c;">
            <span>Desconto em Salários & Benefícios:</span>
            <span data-adv-prev-ded style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">-${escapeHtml(formatCurrency(entered, currency))}</span>
          </div>
          <div style="display:flex;justify-content:space-between;font-size:11.5px;font-weight:900;color:#0f172a;padding-top:5px;border-top:1px dashed #6ee7b7;">
            <span>Volta para o salário previsto:</span>
            <span data-adv-prev-diff style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#059669;">+${escapeHtml(formatCurrency(entered > 0 ? diffBackToSalary : 0, currency))}</span>
          </div>
        </div>

        <div data-adv-err style="display:none;padding:9px 12px;border-radius:12px;background:#fff1f2;border:1px solid #fecdd3;color:#be123c;font-size:11px;font-weight:700;"></div>

        <div style="display:grid;grid-template-columns:1fr 2fr;gap:8px;margin-top:2px;">
          <button type="button" data-adv-back ${isSaving ? 'disabled' : ''} style="padding:12px;border-radius:14px;border:1px solid #e2e8f0;background:#ffffff;color:#475569;font-size:12px;font-weight:800;cursor:pointer;">
            Voltar
          </button>
          <button type="button" data-adv-confirm ${
            isSaving || !isValid ? 'disabled' : ''
          } style="padding:13px;border-radius:14px;border:none;background:${
      isValid ? 'linear-gradient(135deg,#059669,#0d9488)' : '#cbd5e1'
    };color:#ffffff;font-size:12px;font-weight:900;letter-spacing:0.04em;text-transform:uppercase;cursor:${
      isValid ? 'pointer' : 'not-allowed'
    };">
            ${isSaving ? 'Atualizando...' : 'Confirmar Valor Real'}
          </button>
        </div>
      </div>
    `;

    card.querySelectorAll('[data-adv-close]').forEach((b) =>
      b.addEventListener('click', () => !isSaving && closeAdvanceOverlay())
    );
    card.querySelector('[data-adv-back]')?.addEventListener('click', () => {
      if (isSaving) return;
      step = 'choose';
      render();
    });

    const updateLivePreview = () => {
      const val = getParsedInput();
      const diff = Math.max(0, Math.round((originalAmount - val) * 100) / 100);
      const validNow = val > 0 && val < originalAmount;

      const inEl = card.querySelector('[data-adv-prev-in]');
      const dedEl = card.querySelector('[data-adv-prev-ded]');
      const diffEl = card.querySelector('[data-adv-prev-diff]');
      const confirmBtn = card.querySelector<HTMLButtonElement>('[data-adv-confirm]');
      const errEl = card.querySelector<HTMLElement>('[data-adv-err]');

      if (inEl) inEl.textContent = `+${formatCurrency(val, currency)}`;
      if (dedEl) dedEl.textContent = `-${formatCurrency(val, currency)}`;
      if (diffEl) diffEl.textContent = `+${formatCurrency(val > 0 ? diff : 0, currency)}`;

      if (errEl) {
        if (val >= originalAmount && val > 0) {
          errEl.style.display = 'block';
          errEl.textContent = `O valor precisa ser menor que ${origFormatted}. Para o valor cheio, volte e escolha "Recebida como total".`;
        } else {
          errEl.style.display = 'none';
        }
      }

      if (confirmBtn) {
        confirmBtn.disabled = !validNow || isSaving;
        confirmBtn.style.background = validNow
          ? 'linear-gradient(135deg,#059669,#0d9488)'
          : '#cbd5e1';
        confirmBtn.style.cursor = validNow ? 'pointer' : 'not-allowed';
      }
    };

    const numInput = card.querySelector<HTMLInputElement>('[data-adv-input]');
    numInput?.addEventListener('input', () => {
      inputStr = numInput.value;
      updateLivePreview();
    });

    card.querySelectorAll<HTMLButtonElement>('[data-adv-pct]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pct = Number(btn.dataset.advPct) || 50;
        const val = Math.round(((originalAmount * pct) / 100) * 100) / 100;
        inputStr = String(val);
        if (numInput) numInput.value = inputStr;
        updateLivePreview();
      });
    });

    const accSel = card.querySelector<HTMLSelectElement>('[data-adv-acc]');
    accSel?.addEventListener('change', () => {
      selectedAccountId = accSel.value;
    });

    card.querySelector('[data-adv-confirm]')?.addEventListener('click', async () => {
      if (isSaving) return;
      const finalAmt = getParsedInput();
      if (finalAmt <= 0 || finalAmt >= originalAmount) return;

      isSaving = true;
      render();
      try {
        await confirmSalaryAdvanceReceipt({
          income,
          activeMonth,
          originalAmount,
          approvedAmount: finalAmt,
          accountId: selectedAccountId,
        });
        closeAdvanceOverlay();
        showToast(
          `Recebido ${formatCurrency(finalAmt, currency)}! Salários & Benefícios atualizado para -${formatCurrency(finalAmt, currency)}.`
        );
      } catch (err) {
        console.warn('[salaryAdvanceReceiptFlow] Lower amount receipt failed:', err);
        isSaving = false;
        render();
      }
    });
  };

  render();
  overlay.appendChild(card);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && !isSaving) closeAdvanceOverlay();
  });
  document.body.appendChild(overlay);
}

/**
 * Checks if any scheduled salary advance has reached/passed its deposit date while still pending.
 * Surfaces the 2-option modal once per session so scheduled advances are never forgotten
 * and the user can confirm either the full amount or a lower approved amount.
 */
function checkDueScheduledAdvances() {
  if (!liveIncomes.length) return;
  if (document.getElementById(OVERLAY_ID)) return;

  const todayStr = formatLocalDateYYYYMMDD(new Date());

  for (const inc of liveIncomes) {
    if (!inc.id.startsWith('inc_advance_')) continue;
    if (!inc.expectedDate || !/^\d{4}-\d{2}-\d{2}$/.test(inc.expectedDate)) continue;
    if (inc.expectedDate > todayStr) continue;
    if (promptedDueAdvanceIds.has(inc.id)) continue;

    const targetMonth = inc.startMonth || inc.expectedDate.slice(0, 7);
    const isAlreadyReceived = liveStatuses.some(
      (st) =>
        st.itemType === 'income' &&
        st.itemId === inc.id &&
        st.month === targetMonth &&
        st.isCompleted
    );
    if (isAlreadyReceived) continue;

    promptedDueAdvanceIds.add(inc.id);
    window.setTimeout(() => {
      if (!document.getElementById(OVERLAY_ID)) {
        openSalaryAdvanceReceiptModal({
          income: inc,
          activeMonth: targetMonth,
          isDueDateBanner: true,
        });
      }
    }, 900);
    break;
  }
}

function clearSubscriptions() {
  unsubs.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore
    }
  });
  unsubs = [];
  liveIncomes = [];
  liveAccounts = [];
  liveJobs = [];
  liveStatuses = [];
}

function subscribeForUser(uid: string) {
  clearSubscriptions();
  currentUid = uid;

  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'incomes'),
      (snap) => {
        liveIncomes = snap.docs.map((d) => ({
          ...(d.data() as Omit<AdvanceIncomeRecord, 'id'>),
          id: d.id,
        }));
        checkDueScheduledAdvances();
      },
      () => {}
    )
  );

  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'accounts'),
      (snap) => {
        liveAccounts = snap.docs
          .map((d) => ({ ...(d.data() as AccountItem), id: d.id }))
          .filter((a) => a.isActive !== false);
      },
      () => {}
    )
  );

  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'labor_jobs'),
      (snap) => {
        liveJobs = snap.docs.map((d) => ({ ...(d.data() as LaborJob), id: d.id }));
      },
      () => {}
    )
  );

  unsubs.push(
    onSnapshot(
      collection(db, 'users', uid, 'monthly_status'),
      (snap) => {
        liveStatuses = snap.docs.map((d) => ({
          ...(d.data() as Omit<StatusRecordLite, 'id'>),
          id: d.id,
        }));
        checkDueScheduledAdvances();
      },
      () => {}
    )
  );
}

export function initSalaryAdvanceReceiptFlow() {
  if (initialized || typeof window === 'undefined' || typeof document === 'undefined') return;
  initialized = true;

  onAuthStateChanged(auth, (user) => {
    if (user?.uid) {
      if (user.uid !== currentUid) {
        subscribeForUser(user.uid);
      }
    } else {
      currentUid = null;
      clearSubscriptions();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAdvanceOverlay();
  });

  // Capture-phase interceptor: runs BEFORE incomePartialReceipt.ts and React handlers,
  // and intercepts ONLY pending Salary Advance incomes!
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;

      const btn = target.closest('button') as HTMLButtonElement | null;
      if (!btn) return;
      if (btn.dataset.bypassAdvanceCheck === '1') return;

      if (
        btn.closest(`#${OVERLAY_ID}`) ||
        btn.closest('#sisfinz-partial-receipt-overlay') ||
        btn.closest('#sisfinz-salary-breakdown-overlay') ||
        btn.closest('#sisfinz-salary-editor-overlay') ||
        btn.closest('#sisfinz-item-receive-overlay') ||
        btn.closest('header, nav, [role="dialog"]')
      ) {
        return;
      }

      if (!isCheckIconButton(btn)) return;

      const actionGroup = btn.parentElement;
      if (!actionGroup) return;
      if (!/\+\s*(?:R\$|US\$|ARS|BRL|USD|EUR|PYG|\$|€|₲)/.test(actionGroup.textContent || '')) {
        return;
      }

      // Only intercept PENDING (unchecked) salary advances
      const cls = btn.className || '';
      const isGreenChecked =
        (cls.includes('bg-emerald-500') || cls.includes('bg-emerald-600')) &&
        btn.dataset.sfClockDecorated !== '1';
      if (isGreenChecked) return;

      const row = findIncomeCardRow(btn);
      if (!row) return;

      const advanceIncome = matchAdvanceIncomeFromRow(row);
      if (!advanceIncome) return;

      // Intercept exclusively for Salary Advance incomes
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      const activeMonth = detectActiveDashboardMonth();
      openSalaryAdvanceReceiptModal({
        originalButton: btn,
        income: advanceIncome,
        activeMonth,
      });
    },
    true
  );
}
