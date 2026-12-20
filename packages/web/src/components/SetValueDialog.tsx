import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import * as stylex from "@stylexjs/stylex";
import { Button } from "@astryxdesign/core";
import type { PublicSecretVariable } from "@dldc/deployer-api";
import { describeError } from "../api.ts";
import { expectedValueHint, secretTypeLabel } from "../format.ts";
import { styles } from "../ui.ts";

export interface SetValueDialogProps {
  group: string;
  variable: PublicSecretVariable;
  onSave: (value: string) => Promise<void>;
  onClose: () => void;
}

export function SetValueDialog({ group, variable, onSave, onClose }: SetValueDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const [value, setValue] = useState("");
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
    if (value.length === 0) {
      setError("Enter a value before saving.");
      return;
    }
    setError(null);
    setIsSaving(true);
    try {
      await onSave(value);
    } catch (saveError) {
      setError(describeError(saveError));
    } finally {
      setIsSaving(false);
    }
  }

  const inputMode = variable.type === "number" ? "decimal" : undefined;

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby={titleId}
      aria-describedby={error === null ? hintId : `${hintId} ${errorId}`}
      onCancel={(event) => {
        if (isSaving) event.preventDefault();
      }}
      onClose={onClose}
    >
      <div {...stylex.props(styles.dialogBody)}>
        <h2 id={titleId} {...stylex.props(styles.dialogTitle)}>
          Set {group}/{variable.name}
        </h2>
        <form {...stylex.props(styles.field)} aria-labelledby={titleId} onSubmit={handleSubmit}>
          <p {...stylex.props(styles.dialogText)}>
            {variable.secret
              ? "This is a secret value. It is sent to the controller and will never be displayed again."
              : `This value is stored as a ${secretTypeLabel(variable.type).toLowerCase()} and is visible in the declarations view when resolved.`}
          </p>
          <label htmlFor={inputId} {...stylex.props(styles.label)}>
            New value <span aria-hidden="true">*</span>
          </label>
          <input
            id={inputId}
            autoFocus
            name="value"
            type={variable.secret ? "password" : "text"}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            inputMode={inputMode}
            aria-invalid={error === null ? undefined : true}
            aria-describedby={error === null ? hintId : `${hintId} ${errorId}`}
            {...stylex.props(styles.input, error !== null && styles.inputError)}
          />
          <p id={hintId} {...stylex.props(styles.hint)}>
            {expectedValueHint(variable)}
            {variable.generate && variable.length !== undefined
              ? ` Generated values use length ${String(variable.length)}.`
              : ""}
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
              label="Save value"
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
