import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import * as stylex from "@stylexjs/stylex";
import { Button } from "@astryxdesign/core";
import type { PublicBackupMetadataEntry, PublicBackupSnapshotInput } from "@dldc/deployer-api";
import { describeError } from "../api.ts";
import { styles } from "../ui.ts";

export interface RecordSnapshotDialogProps {
  kind: "backup" | "restore";
  onSave: (service: string, snapshot: PublicBackupSnapshotInput) => Promise<void>;
  onClose: () => void;
}

export function RecordSnapshotDialog({ kind, onSave, onClose }: RecordSnapshotDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const serviceId = useId();
  const atId = useId();
  const labelId = useId();
  const referenceId = useId();
  const metadataId = useId();
  const metadataHintId = useId();
  const errorId = useId();
  const [service, setService] = useState("");
  const [at, setAt] = useState("");
  const [label, setLabel] = useState("");
  const [reference, setReference] = useState("");
  const [metadataText, setMetadataText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (service.trim() === "") {
      setError("Enter the service name.");
      return;
    }

    let metadata: PublicBackupMetadataEntry[];
    try {
      metadata = parseMetadataLines(metadataText);
    } catch (parseError) {
      setError(describeError(parseError));
      return;
    }

    const snapshot: PublicBackupSnapshotInput = {};
    if (at.trim() !== "") snapshot.at = at.trim();
    if (label.trim() !== "") snapshot.label = label.trim();
    if (reference.trim() !== "") snapshot.reference = reference.trim();
    if (metadata.length > 0) snapshot.metadata = metadata;

    setError(null);
    setIsSaving(true);
    try {
      await onSave(service.trim(), snapshot);
    } catch (saveError) {
      setError(describeError(saveError));
    } finally {
      setIsSaving(false);
    }
  }

  const title = kind === "backup" ? "Record backup" : "Record restore";
  const noun = kind === "backup" ? "backup" : "restore";

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby={titleId}
      aria-describedby={error === null ? metadataHintId : `${metadataHintId} ${errorId}`}
      onCancel={(event) => {
        if (isSaving) event.preventDefault();
      }}
      onClose={onClose}
    >
      <div {...stylex.props(styles.dialogBody)}>
        <h2 id={titleId} {...stylex.props(styles.dialogTitle)}>
          {title}
        </h2>
        <form {...stylex.props(styles.field)} aria-labelledby={titleId} onSubmit={handleSubmit}>
          <p {...stylex.props(styles.dialogText)}>
            The controller only records metadata for a completed {noun} that you already ran and
            verified; it does not perform the {noun}. Do not include secrets in these fields.
          </p>
          <label htmlFor={serviceId} {...stylex.props(styles.label)}>
            Service <span aria-hidden="true">*</span>
          </label>
          <input
            id={serviceId}
            autoFocus
            name="service"
            type="text"
            value={service}
            onChange={(event) => setService(event.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="postgres"
            required
            aria-invalid={error === null ? undefined : true}
            aria-describedby={error === null ? undefined : errorId}
            {...stylex.props(styles.input, error !== null && styles.inputError)}
          />
          <label htmlFor={atId} {...stylex.props(styles.label)}>
            Time (optional)
          </label>
          <input
            id={atId}
            name="at"
            type="text"
            value={at}
            onChange={(event) => setAt(event.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="2026-02-01T00:00:00Z (defaults to now)"
            {...stylex.props(styles.input)}
          />
          <label htmlFor={labelId} {...stylex.props(styles.label)}>
            Label (optional)
          </label>
          <input
            id={labelId}
            name="label"
            type="text"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            autoComplete="off"
            autoCorrect="off"
            placeholder="nightly"
            {...stylex.props(styles.input)}
          />
          <label htmlFor={referenceId} {...stylex.props(styles.label)}>
            Reference (optional)
          </label>
          <input
            id={referenceId}
            name="reference"
            type="text"
            value={reference}
            onChange={(event) => setReference(event.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="s3://backups/postgres.dump"
            {...stylex.props(styles.input)}
          />
          <label htmlFor={metadataId} {...stylex.props(styles.label)}>
            Metadata (optional)
          </label>
          <textarea
            id={metadataId}
            name="metadata"
            value={metadataText}
            onChange={(event) => setMetadataText(event.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={"tool=pg_dump\nsizeBytes=1024"}
            aria-describedby={metadataHintId}
            {...stylex.props(styles.input, styles.textarea)}
          />
          <p id={metadataHintId} {...stylex.props(styles.hint)}>
            One name=value entry per line (up to 50 entries).
          </p>
          {error !== null ? (
            <p id={errorId} role="alert" {...stylex.props(styles.errorText)}>
              <span aria-hidden="true">! </span>
              {error}
            </p>
          ) : null}
          <div {...stylex.props(styles.dialogActions)}>
            <Button
              type="button"
              label="Cancel"
              variant="ghost"
              onClick={onClose}
              isDisabled={isSaving}
            />
            <Button
              type="submit"
              label={title}
              variant="primary"
              isLoading={isSaving}
              isDisabled={isSaving}
            />
          </div>
        </form>
      </div>
    </dialog>
  );
}

function parseMetadataLines(text: string): PublicBackupMetadataEntry[] {
  const entries: PublicBackupMetadataEntry[] = [];
  const lines = text.split(/\r?\n/u);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "") continue;
    const equals = line.indexOf("=");
    const name = equals <= 0 ? "" : line.slice(0, equals).trim();
    if (name === "") {
      throw new Error(`Metadata line ${JSON.stringify(rawLine)} must be name=value.`);
    }
    entries.push({ name, value: line.slice(equals + 1).trim() });
  }
  return entries;
}
