import * as stylex from "@stylexjs/stylex";
import { Card, Heading } from "@astryxdesign/core";
import { Link } from "@tanstack/react-router";
import { styles } from "../ui.ts";

export function NotFoundPage() {
  return (
    <section aria-labelledby="not-found-title">
      <Card>
        <div {...stylex.props(styles.pageHeadingGroup, styles.alertStack)}>
          <Heading level={1} id="not-found-title">
            Page not found
          </Heading>
          <p {...stylex.props(styles.summaryHint)}>
            The page you requested does not exist in this management console.
          </p>
          <Link to="/" {...stylex.props(styles.link)}>
            Return to the overview
          </Link>
        </div>
      </Card>
    </section>
  );
}
