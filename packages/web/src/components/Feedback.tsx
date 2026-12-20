import * as stylex from "@stylexjs/stylex";
import { styles } from "../ui.ts";

export function LiveFeedback({ message }: { message: string | null }) {
  return (
    <div role="status" aria-live="polite">
      {message === null ? null : (
        <div {...stylex.props(styles.feedback)}>
          <span aria-hidden="true">✓</span>
          <span>{message}</span>
        </div>
      )}
    </div>
  );
}

export function ErrorNotice({ message }: { message: string | null }) {
  if (message === null) return null;
  return (
    <div role="alert" {...stylex.props(styles.feedback, styles.feedbackError)}>
      <span aria-hidden="true">!</span>
      <span>{message}</span>
    </div>
  );
}
