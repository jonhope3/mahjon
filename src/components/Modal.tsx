// ============================================================
// Modal - shared overlay shell (help, settings, hand card, …)
// ============================================================

import {
  useEffect,
  useRef,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useBackHandler } from '../navigation';

interface ModalProps {
  title: string;
  titleId?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  overlayClassName?: string;
  /** Default true. Help / Confirm set false so a mis-tap doesn’t dismiss. */
  closeOnOverlayClick?: boolean;
  closeOnEscape?: boolean;
  /** Show top-right close button (default true). */
  showCloseButton?: boolean;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';

// Track open modal stack so scroll lock is ref-counted and Escape only closes the top modal.
const modalStack: number[] = [];
let nextModalId = 1;

function pushModal(id: number) {
  modalStack.push(id);
  if (modalStack.length === 1) {
    document.documentElement.classList.add('has-open-modal');
  }
}

function removeModal(id: number) {
  const idx = modalStack.lastIndexOf(id);
  if (idx !== -1) modalStack.splice(idx, 1);
  if (modalStack.length === 0) {
    document.documentElement.classList.remove('has-open-modal');
  }
}

function isTopModal(id: number): boolean {
  return modalStack[modalStack.length - 1] === id;
}

export function Modal({
  title,
  titleId = 'modal-title',
  onClose,
  children,
  footer,
  className = '',
  overlayClassName = '',
  closeOnOverlayClick = true,
  closeOnEscape = true,
  showCloseButton = true,
}: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const modalIdRef = useRef<number>(0);
  if (modalIdRef.current === 0) modalIdRef.current = nextModalId++;

  // Android hardware/gesture Back & iOS swipe-back dismisses the topmost modal.
  useBackHandler(true, onClose);

  useEffect(() => {
    const id = modalIdRef.current;
    pushModal(id);
    return () => removeModal(id);
  }, []);

  useEffect(() => {
    previouslyFocused.current = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    if (!panel) return;

    const focusables = () =>
      Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        el => !el.hasAttribute('disabled') && el.tabIndex !== -1,
      );

    // Focus the dialog panel itself (preventScroll) rather than an <input>,
    // so opening Settings or Hand Card on iOS/Android doesn't pop up the keyboard.
    panel.focus({ preventScroll: true });

    const onKeyDown = (e: KeyboardEvent) => {
      if (!isTopModal(modalIdRef.current)) return;
      if (e.key === 'Escape' && closeOnEscape) {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const firstEl = items[0]!;
      const lastEl = items[items.length - 1]!;
      if (e.shiftKey && (document.activeElement === firstEl || document.activeElement === panel)) {
        e.preventDefault();
        lastEl.focus();
      } else if (!e.shiftKey && document.activeElement === lastEl) {
        e.preventDefault();
        firstEl.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previouslyFocused.current?.focus?.({ preventScroll: true });
    };
  }, [onClose, closeOnEscape]);

  const onOverlayClick = () => {
    if (closeOnOverlayClick) onClose();
  };

  const stop = (e: MouseEvent) => e.stopPropagation();

  const onPanelKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape' && closeOnEscape) {
      e.stopPropagation();
      e.preventDefault();
      onClose();
    }
  };

  const content = (
    <div
      className={`modal-overlay ${overlayClassName}`.trim()}
      onClick={onOverlayClick}
      role="presentation"
    >
      <div
        ref={panelRef}
        className={`modal-content ${className}`.trim()}
        onClick={stop}
        onKeyDown={onPanelKeyDown}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="modal-header">
          <h2 id={titleId}>{title}</h2>
          {showCloseButton && (
            <button
              type="button"
              className="modal-close-btn"
              onClick={onClose}
              aria-label={`Close ${title}`}
            >
              ✕
            </button>
          )}
        </div>
        {children}
        {footer}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
