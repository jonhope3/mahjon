// ============================================================
// usePortraitOnlyPrompt - Landscape phone prompt immune to keyboards
// ============================================================
//
// Pure CSS `@media (orientation: landscape) and (max-height: 520px)`
// triggers falsely on Android Chrome whenever the virtual keyboard opens
// (viewport shrinks to e.g. 412x420 -> wider than tall -> landscape!).
// This hook checks real device orientation and active text inputs so
// typing in Hand Card search or Settings never shows "Rotate Your Device".

import { useEffect, useState } from 'react';

function isTextInputFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable
  );
}

function computeNeedsRotate(): boolean {
  if (typeof window === 'undefined') return false;

  // Ignore if user is typing (soft keyboard shrinks viewport on Android).
  if (isTextInputFocused()) return false;

  const isCoarse =
    window.matchMedia('(pointer: coarse)').matches ||
    window.matchMedia('(hover: none)').matches;
  if (!isCoarse) return false;

  // Only target phones (short side < 600px). Tablets (iPad mini >= 744px) play great in landscape.
  const shortSide = Math.min(window.screen.width, window.screen.height);
  if (shortSide >= 600) return false;

  // Prefer Screen Orientation API when available so keyboard resize never spoofs landscape.
  const orientType = window.screen.orientation?.type;
  if (orientType) {
    if (!orientType.startsWith('landscape')) return false;
    return window.innerHeight <= 520;
  }

  // Fallback for older iOS Safari without screen.orientation
  const isLandscapeViewport = window.innerWidth > window.innerHeight;
  return isLandscapeViewport && window.innerHeight <= 520 && window.innerWidth <= 1100;
}

export function usePortraitOnlyPrompt(): boolean {
  const [show, setShow] = useState(() => computeNeedsRotate());

  useEffect(() => {
    const sync = () => setShow(computeNeedsRotate());
    sync();

    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    window.screen.orientation?.addEventListener?.('change', sync);
    document.addEventListener('focusin', sync);
    document.addEventListener('focusout', sync);

    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', sync);
      window.screen.orientation?.removeEventListener?.('change', sync);
      document.removeEventListener('focusin', sync);
      document.removeEventListener('focusout', sync);
    };
  }, []);

  return show;
}
