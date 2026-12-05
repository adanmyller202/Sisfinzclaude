/**
 * Enhances the Finance dashboard horizontal tab bar
 * (Extrato, Visão Geral, Faturas do Mês, Próximas Faturas, Receitas, Despesas, etc.):
 * 1. Smoothly scrolls the tab bar to the top of the viewport (right below the sticky header)
 *    and smoothly centers the clicked tab horizontally whenever ANY tab is selected.
 * 2. Adds tactile spring & panel reveal animations on tab transitions.
 * 3. Highlights the "Atrasadas (N)" filter button inside Faturas do Mês with a soft,
 *    elegant pulsing red alert whenever N > 0 — immediately visible without clicking it.
 */

import {
  repairCachedIncomesSynchronously,
  repairMissingIncomeExpectedDates,
} from '../components/ErrorBoundary';
import { initSalaryBreakdownViewer } from './salaryBreakdownViewer';
import { initBrandLogoSync } from './brandLogoSync';
import { initIncomePartialReceipt } from './incomePartialReceipt';

const FINANCE_TAB_KEYWORDS = [
  'extrato',
  'extracto',
  'visao geral',
  'vision general',
  'overview',
  'resumen',
  'faturas do mes',
  'facturas del mes',
  'faturas',
  'facturas',
  'proximas',
  'upcoming',
  'receitas',
  'rendas',
  'ingresos',
  'incomes',
  'despesas',
  'gastos',
  'expenses',
];

const OVERDUE_PULSE_CLASS = 'sf-overdue-pulse-btn';
const TAB_BAR_ENHANCED_CLASS = 'sf-tab-bar-enhanced';
const TAB_POP_CLASS = 'sf-tab-active-pop';
const PANEL_ANCHOR_CLASS = 'sf-tab-panel-anchor';
const PANEL_REVEAL_CLASS = 'sf-tab-panel-reveal';

let pendingTimers: number[] = [];
let horizontalAnimRaf: number | null = null;

const clearPendingTimers = () => {
  for (const id of pendingTimers) {
    window.clearTimeout(id);
  }
  pendingTimers = [];
};

const normalizeText = (text: string): string =>
  (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const isInsideFixedOrOverlay = (el: HTMLElement): boolean => {
  if (el.closest('header, nav, [role="dialog"]')) return true;
  let node: HTMLElement | null = el;
  while (node && node !== document.body && node !== document.documentElement) {
    if (window.getComputedStyle(node).position === 'fixed') return true;
    node = node.parentElement;
  }
  return false;
};

const findFinanceTabBar = (button: HTMLElement): HTMLElement | null => {
  if (isInsideFixedOrOverlay(button)) return null;

  let candidate: HTMLElement | null = button.parentElement;
  for (let depth = 0; depth < 2 && candidate; depth++) {
    const directButtons = Array.from(candidate.children).filter(
      (child): child is HTMLElement => child.tagName === 'BUTTON'
    );
    const buttons =
      directButtons.length >= 4
        ? directButtons
        : Array.from(candidate.querySelectorAll<HTMLElement>('button'));

    if (buttons.length >= 4 && buttons.length <= 12) {
      let matchedTabs = 0;
      for (const btn of buttons) {
        const text = normalizeText(btn.textContent || '');
        if (FINANCE_TAB_KEYWORDS.some((kw) => text.includes(kw))) {
          matchedTabs++;
        }
      }
      if (matchedTabs >= 3) {
        return candidate;
      }
    }
    candidate = candidate.parentElement;
  }

  return null;
};

const findScrollableVerticalParent = (el: HTMLElement): HTMLElement | null => {
  let node: HTMLElement | null = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight + 2
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
};

/**
 * Custom rAF cubic ease-out horizontal centering so it NEVER collides with
 * native vertical smooth scrolling on iOS Safari / Chrome Mobile.
 */
const centerTabHorizontallySmooth = (tabBar: HTMLElement, button: HTMLElement) => {
  const scrollContainer =
    tabBar.scrollWidth > tabBar.clientWidth + 2
      ? tabBar
      : tabBar.parentElement && tabBar.parentElement.scrollWidth > tabBar.parentElement.clientWidth + 2
      ? tabBar.parentElement
      : null;

  if (!scrollContainer) return;

  if (horizontalAnimRaf !== null) {
    window.cancelAnimationFrame(horizontalAnimRaf);
    horizontalAnimRaf = null;
  }

  const barRect = scrollContainer.getBoundingClientRect();
  const btnRect = button.getBoundingClientRect();
  const startLeft = scrollContainer.scrollLeft;
  const targetLeft =
    startLeft + (btnRect.left - barRect.left) - (barRect.width - btnRect.width) / 2;
  const maxLeft = Math.max(0, scrollContainer.scrollWidth - scrollContainer.clientWidth);
  const clampedTarget = Math.max(0, Math.min(targetLeft, maxLeft));
  const delta = clampedTarget - startLeft;

  if (Math.abs(delta) < 1) return;

  const prefersReduced =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReduced) {
    scrollContainer.scrollLeft = clampedTarget;
    return;
  }

  const duration = 340;
  const startTime = performance.now();

  const step = (now: number) => {
    const elapsed = now - startTime;
    const progress = Math.min(1, elapsed / duration);
    // Smooth cubic ease-out
    const eased = 1 - Math.pow(1 - progress, 3);
    scrollContainer.scrollLeft = startLeft + delta * eased;
    if (progress < 1) {
      horizontalAnimRaf = window.requestAnimationFrame(step);
    } else {
      horizontalAnimRaf = null;
    }
  };

  horizontalAnimRaf = window.requestAnimationFrame(step);
};

/**
 * Ensures the active tab's content container right below the tab bar has enough
 * min-height to allow the tab bar to dock cleanly at the top of the viewport,
 * and triggers a silky entrance animation on the revealed content.
 */
const animateTabContentBelow = (tabBar: HTMLElement, playReveal: boolean) => {
  const wrapper = tabBar.parentElement;
  if (!wrapper) return;

  const nextSection = wrapper.nextElementSibling as HTMLElement | null;
  if (!nextSection) return;

  if (!nextSection.classList.contains(PANEL_ANCHOR_CLASS)) {
    nextSection.classList.add(PANEL_ANCHOR_CLASS);
  }

  if (playReveal) {
    nextSection.classList.remove(PANEL_REVEAL_CLASS);
    // Force reflow so animation replays cleanly on every tab switch
    void nextSection.offsetWidth;
    nextSection.classList.add(PANEL_REVEAL_CLASS);
  }
};

const scrollTabBarToTop = (tabBar: HTMLElement) => {
  if (!document.body.contains(tabBar)) return;

  animateTabContentBelow(tabBar, false);

  const header = document.querySelector<HTMLElement>('header');
  const headerBottom = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
  const topPadding = Math.ceil(headerBottom) + 8;

  const scrollParent = findScrollableVerticalParent(tabBar);
  if (scrollParent) {
    const parentRect = scrollParent.getBoundingClientRect();
    const barRect = tabBar.getBoundingClientRect();
    const desiredTop = scrollParent.scrollTop + (barRect.top - parentRect.top) - 8;
    const maxTop = Math.max(0, scrollParent.scrollHeight - scrollParent.clientHeight);
    const clampedTop = Math.max(0, Math.min(desiredTop, maxTop));
    scrollParent.scrollTo({ top: clampedTop, behavior: 'smooth' });
    return;
  }

  const barRect = tabBar.getBoundingClientRect();
  const currentScrollY =
    window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
  const desiredY = Math.max(0, currentScrollY + barRect.top - topPadding);
  const docHeight = Math.max(
    document.documentElement.scrollHeight,
    document.body.scrollHeight
  );
  const maxScrollY = Math.max(0, docHeight - window.innerHeight);
  const clampedY = Math.max(0, Math.min(desiredY, maxScrollY));

  window.scrollTo({ top: clampedY, behavior: 'smooth' });
};

/**
 * Decorates the "Atrasadas (N)" filter button inside Faturas do Mês with a soft,
 * elegant pulsing red animation whenever N > 0 (no extra text added).
 */
const syncOverdueFilterPulse = () => {
  if (typeof document === 'undefined') return;
  const buttons = document.querySelectorAll<HTMLButtonElement>('button');

  for (const btn of Array.from(buttons)) {
    if (btn.closest('header, nav, [role="dialog"]')) continue;
    const norm = normalizeText(btn.textContent || '');
    if (!norm || norm.length > 26) {
      if (btn.classList.contains(OVERDUE_PULSE_CLASS)) {
        btn.classList.remove(OVERDUE_PULSE_CLASS);
      }
      continue;
    }

    const match = norm.match(/^(?:atrasadas?|vencidas?|overdue)\s*\((\d+)\)$/);
    if (!match) {
      if (btn.classList.contains(OVERDUE_PULSE_CLASS)) {
        btn.classList.remove(OVERDUE_PULSE_CLASS);
      }
      continue;
    }

    const count = Number(match[1]) || 0;
    if (count > 0) {
      if (!btn.classList.contains(OVERDUE_PULSE_CLASS)) {
        btn.classList.add(OVERDUE_PULSE_CLASS);
      }
    } else if (btn.classList.contains(OVERDUE_PULSE_CLASS)) {
      btn.classList.remove(OVERDUE_PULSE_CLASS);
    }
  }
};

let initialized = false;

export function initTabBarAutoScroll() {
  if (initialized || typeof window === 'undefined' || typeof document === 'undefined') return;
  initialized = true;

  // Proactively repair any income cached without expectedDate before React mounts
  repairCachedIncomesSynchronously();
  repairMissingIncomeExpectedDates().catch(() => {});

  // Enable interactive salary composition breakdown viewer & inline editor on synced salary incomes
  initSalaryBreakdownViewer();

  // Enable animated Total vs. Partial receipt modal & orange clock status on pending incomes
  initIncomePartialReceipt();

  // Apply the new SisFinz vector logo across all screens & legacy logo slots
  initBrandLogoSync();

  // Cancel any scheduled scroll adjustment only when the user actually drags or scrolls manually
  window.addEventListener('touchmove', clearPendingTimers, { passive: true });
  window.addEventListener('wheel', clearPendingTimers, { passive: true });

  // Keep the Atrasadas (N) pulsing red alert synced automatically as DOM updates
  let overdueRaf: number | null = null;
  const scheduleOverdueSync = () => {
    if (overdueRaf !== null) return;
    overdueRaf = window.requestAnimationFrame(() => {
      overdueRaf = null;
      syncOverdueFilterPulse();
    });
  };

  const observer = new MutationObserver(scheduleOverdueSync);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  window.setTimeout(syncOverdueFilterPulse, 250);

  document.addEventListener(
    'click',
    (event) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;

      const button = target.closest('button') as HTMLElement | null;
      if (!button) return;

      const tabBar = findFinanceTabBar(button);
      if (!tabBar) return;

      clearPendingTimers();

      if (!tabBar.classList.contains(TAB_BAR_ENHANCED_CLASS)) {
        tabBar.classList.add(TAB_BAR_ENHANCED_CLASS);
      }

      // Tactile spring pop on the clicked tab
      button.classList.remove(TAB_POP_CLASS);
      void button.offsetWidth;
      button.classList.add(TAB_POP_CLASS);

      // Smoothly center the selected tab horizontally
      centerTabHorizontallySmooth(tabBar, button);

      // Wait for React to mount the newly selected tab content, ensure min-height,
      // replay the silky reveal animation, and scroll the tab bar cleanly to the top
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          animateTabContentBelow(tabBar, true);
          scrollTabBarToTop(tabBar);
          syncOverdueFilterPulse();
        });
      });

      // Gentle follow-up in case async content or framer-motion layout settles slightly later
      pendingTimers.push(
        window.setTimeout(() => {
          scrollTabBarToTop(tabBar);
          syncOverdueFilterPulse();
        }, 180)
      );
    },
    true
  );
}
