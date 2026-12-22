import { useEffect, useId, useRef, type ChangeEvent } from "react";
import * as stylex from "@stylexjs/stylex";
import { Button, Heading } from "@astryxdesign/core";
import { styles } from "../ui.ts";

export interface BackupRestoreDialogProps {
  error: string | null;
  onDownload: () => void;
  onRestoreFile: (event: ChangeEvent<HTMLInputElement>) => void;
  onClose: () => void;
}

export function BackupRestoreDialog({
  error,
  onDownload,
  onRestoreFile,
  onClose,
}: BackupRestoreDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const warningId = useId();
  const errorId = useId();
  const downloadTitleId = useId();
  const restoreTitleId = useId();
  const restoreInputId = useId();
  const restoreHelpId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  const descriptionIds =
    error === null ? `${descriptionId} ${warningId}` : `${descriptionId} ${warningId} ${errorId}`;

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionIds}
      onClose={onClose}
    >
      <div {...stylex.props(styles.dialogBody)}>
        <h2 id={titleId} {...stylex.props(styles.dialogTitle)}>
          Backup &amp; restore
        </h2>
        <p id={descriptionId} {...stylex.props(styles.dialogText)}>
          Export every stored value or restore a version 1 backup. Restore validates the full
          payload before writing anything.
        </p>

        <div id={warningId} {...stylex.props(styles.dialogWarning)}>
          <strong>Plaintext secrets</strong>
          <span>
            Backups contain every stored value, including undeclared values. Store and transfer them
            as sensitive material (for example chmod 600) and delete them when done.
          </span>
        </div>

        <div {...stylex.props(styles.backupColumns)}>
          <section aria-labelledby={downloadTitleId} {...stylex.props(styles.backupPane)}>
            <Heading level={3} id={downloadTitleId}>
              Download backup
            </Heading>
            <p {...stylex.props(styles.hint)}>
              Includes every stored value, including undeclared values, as pretty-printed JSON
              compatible with the host secrets CLI.
            </p>
            <div>
              <Button label="Download backup" variant="secondary" onClick={onDownload} />
            </div>
          </section>

          <section aria-labelledby={restoreTitleId} {...stylex.props(styles.backupPane)}>
            <Heading level={3} id={restoreTitleId}>
              Restore from backup
            </Heading>
            <p {...stylex.props(styles.hint)}>
              Select a JSON backup. Matching stored values are overwritten, values not in the file
              are preserved, and undeclared values are restored but kept out of services.
            </p>
            <div {...stylex.props(styles.field)}>
              <label htmlFor={restoreInputId} {...stylex.props(styles.label)}>
                Backup file
              </label>
              <input
                id={restoreInputId}
                name="restore-file"
                type="file"
                accept=".json,application/json"
                aria-describedby={restoreHelpId}
                onChange={(event) => onRestoreFile(event)}
                {...stylex.props(styles.fileInput)}
              />
              <p id={restoreHelpId} {...stylex.props(styles.hint)}>
                The file is read locally and sent only to the controller for validation and merge.
              </p>
            </div>
          </section>
        </div>

        {error !== null ? (
          <p id={errorId} role="alert" {...stylex.props(styles.errorText)}>
            <span aria-hidden="true">! </span>
            {error}
          </p>
        ) : null}

        <div {...stylex.props(styles.dialogActions)}>
          <button type="button" autoFocus onClick={onClose} {...stylex.props(styles.dialogButton)}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}
