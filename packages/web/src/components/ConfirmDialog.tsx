import { useEffect, useId, useRef, type ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { styles } from "../ui.ts";

export interface ConfirmDialogProps {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "primary" | "destructive";
  isPending?: boolean;
  pendingLabel?: string;
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  tone = "primary",
  isPending = false,
  pendingLabel,
  error = null,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const errorId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby={titleId}
      aria-describedby={error === null ? descriptionId : `${descriptionId} ${errorId}`}
      onCancel={(event) => {
        if (isPending) event.preventDefault();
      }}
      onClose={onClose}
    >
      <div {...stylex.props(styles.dialogBody)}>
        <h2 id={titleId} {...stylex.props(styles.dialogTitle)}>
          {title}
        </h2>
        <div id={descriptionId} {...stylex.props(styles.dialogText)}>
          {description}
        </div>
        {error !== null ? (
          <p id={errorId} role="alert" {...stylex.props(styles.errorText)}>
            <span aria-hidden="true">! </span>
            {error}
          </p>
        ) : null}
        <div {...stylex.props(styles.dialogActions)}>
          <button
            type="button"
            autoFocus
            disabled={isPending}
            onClick={onClose}
            {...stylex.props(styles.dialogButton)}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={onConfirm}
            {...stylex.props(
              styles.dialogButton,
              tone === "destructive" ? styles.dialogButtonDanger : styles.dialogButtonPrimary,
            )}
          >
            {isPending ? (pendingLabel ?? `${confirmLabel}…`) : confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
