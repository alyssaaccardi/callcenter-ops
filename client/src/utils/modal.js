// Shared modal helpers.
// - useEscToClose: install a global keyup listener that fires `onClose` on Esc.
//   Pass `enabled: false` while an async action is in flight.
// - backdropHandler: factory that returns the onMouseDown handler for the
//   modal backdrop with a "dirty" guard. If the form has unsaved changes,
//   the backdrop click triggers window.confirm before closing.

import { useEffect } from 'react';

export function useEscToClose(onClose, { enabled = true } = {}) {
  useEffect(() => {
    if (!enabled) return undefined;
    function onKey(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose?.();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, enabled]);
}

export function backdropHandler({ onClose, dirty, busy, confirmMessage }) {
  return function handleBackdrop(e) {
    if (e.target !== e.currentTarget) return;
    if (busy) return;
    if (dirty) {
      const msg = confirmMessage || 'Discard unsaved changes?';
      if (!window.confirm(msg)) return;
    }
    onClose?.();
  };
}
