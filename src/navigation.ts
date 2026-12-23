// ============================================================
// navigation - Android/iOS back gesture & modal stack manager
// ============================================================
//
// Single-guard history pattern:
//   - At root menu (stack empty), no extra history entry is held, so a
//     system Back exits the app/site normally.
//   - As soon as any non-root screen or modal mounts, we push ONE guard
//     entry `{ mahjonGuard: true }` onto `window.history`.
//   - When the user swipes back (iOS Safari) or presses Back (Android),
//     `popstate` fires, pops and invokes the topmost handler in LIFO order.
//   - If more layers remain open (or if the handler opened a confirmation
//     modal), we immediately re-push the guard entry so the next Back
//     gesture is also captured.
//   - When all layers close via in-app buttons (stack drops to 0 without
//     a popstate), we cleanly pop the guard entry once while suppressing
//     our own popstate listener.

import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';

export interface BackHandlerEntry {
  id: number;
  onBack: () => void;
}

const GUARD_FLAG = 'mahjonGuard';

class NavigationManager {
  private stack: BackHandlerEntry[] = [];
  private nextId = 1;
  private guardPushed = false;
  private ignoreNextPop = 0;
  private listening = false;
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;

  private ensureListener() {
    if (this.listening || typeof window === 'undefined') return;
    this.listening = true;
    window.addEventListener('popstate', this.handlePopState);
  }

  private hasGuardInHistory(): boolean {
    if (typeof window === 'undefined') return false;
    const st = window.history.state as Record<string, unknown> | null;
    return Boolean(st && st[GUARD_FLAG] === true);
  }

  private pushGuard() {
    if (typeof window === 'undefined') return;
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (this.guardPushed && this.hasGuardInHistory()) return;
    try {
      window.history.pushState({ [GUARD_FLAG]: true }, '');
      this.guardPushed = true;
    } catch {
      /* restricted history context */
    }
  }

  private scheduleGuardCleanup() {
    if (typeof window === 'undefined') return;
    if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
    // Defer one macrotask so screen-to-screen swaps (e.g. lobby -> playing,
    // modal close -> confirm open) don't unnecessarily bounce history.back().
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = null;
      if (this.stack.length > 0) return;
      if (this.guardPushed && this.hasGuardInHistory()) {
        this.guardPushed = false;
        this.ignoreNextPop += 1;
        try {
          window.history.back();
        } catch {
          this.ignoreNextPop = Math.max(0, this.ignoreNextPop - 1);
        }
      } else {
        this.guardPushed = false;
      }
    }, 0);
  }

  private handlePopState = () => {
    if (this.ignoreNextPop > 0) {
      this.ignoreNextPop -= 1;
      return;
    }

    // Browser just popped our guard entry.
    this.guardPushed = this.hasGuardInHistory();

    if (this.stack.length === 0) return;

    const top = this.stack[this.stack.length - 1];
    if (!top) return;

    // Invoke the topmost handler (may close a modal, navigate back, or open confirm).
    top.onBack();

    // Re-arm the guard synchronously if any layers are still active after the handler
    // (or schedule a check after React commits state changes).
    queueMicrotask(() => {
      if (this.stack.length > 0) {
        this.pushGuard();
      }
    });
  };

  register(onBack: () => void): () => void {
    this.ensureListener();
    const id = this.nextId++;
    const entry: BackHandlerEntry = { id, onBack };
    this.stack.push(entry);
    this.pushGuard();

    return () => {
      const idx = this.stack.findIndex(item => item.id === id);
      if (idx !== -1) this.stack.splice(idx, 1);
      if (this.stack.length === 0) {
        this.scheduleGuardCleanup();
      }
    };
  }

  /** Exposed for unit tests. */
  get depth(): number {
    return this.stack.length;
  }

  /** Exposed for unit tests. */
  resetForTests() {
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.stack = [];
    this.guardPushed = false;
    this.ignoreNextPop = 0;
    if (this.listening && typeof window !== 'undefined') {
      window.removeEventListener('popstate', this.handlePopState);
      this.listening = false;
    }
  }
}

export const navManager = new NavigationManager();

/**
 * Subscribe a screen or modal to Android system Back / iOS swipe-back.
 * Handlers fire LIFO, so nested modals close one at a time before the screen underneath.
 */
export function useBackHandler(active: boolean, onBack: () => void): void {
  const callbackRef = useRef(onBack);
  callbackRef.current = onBack;

  useEffect(() => {
    if (!active) return;
    return navManager.register(() => callbackRef.current());
  }, [active]);
}

/**
 * Warn before accidentally closing/refreshing the tab during an active game or multiplayer room.
 */
export function useBeforeUnloadGuard(active: boolean): void {
  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Required for Chrome / Safari to show the leave confirmation dialog.
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [active]);
}

/**
 * Safe View Transition helper for screen switches.
 * - Uses flushSync so the DOM actually updates inside the snapshot (fixes
 *   iOS/Android flicker and stale-frame freezes).
 * - Skips transitions when reduced motion is enabled, tab is hidden, or
 *   triggered by a native back gesture.
 */
export function transitionScreen(
  update: () => void,
  options?: { animate?: boolean },
): void {
  const animate = options?.animate ?? true;
  if (!animate || typeof document === 'undefined') {
    update();
    return;
  }
  if (document.visibilityState !== 'visible') {
    update();
    return;
  }
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  ) {
    update();
    return;
  }
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { finished?: Promise<unknown> };
  };
  if (typeof doc.startViewTransition !== 'function') {
    update();
    return;
  }
  try {
    const vt = doc.startViewTransition(() => {
      flushSync(update);
    });
    vt?.finished?.catch(() => {
      /* aborted transitions are benign */
    });
  } catch {
    update();
  }
}
