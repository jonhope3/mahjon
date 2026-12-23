// ============================================================
// ConfirmDialog - In-app confirmation modal (replaces window.confirm)
// ============================================================
//
// `window.confirm()` freezes or fails inconsistently in iOS standalone PWAs
// and Android WebViews. Always use this accessible modal instead.

import { Modal } from './Modal';

export interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <Modal
      title={title}
      titleId="confirm-dialog-title"
      onClose={onCancel}
      closeOnOverlayClick={false}
      className="confirm-dialog"
      overlayClassName="confirm-overlay"
      footer={
        <div className="confirm-dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      }
    >
      <p className="confirm-dialog-message">{message}</p>
    </Modal>
  );
}
