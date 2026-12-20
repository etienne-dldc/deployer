import { Badge } from "@astryxdesign/core";
import type { PublicSecretStatus } from "@dldc/deployer-api";
import { secretStatusLabel } from "../format.ts";

export function SecretStatusBadge({ status }: { status: PublicSecretStatus }) {
  const variant = status === "set" ? "success" : status === "default" ? "info" : "warning";
  const icon = (
    <span aria-hidden="true">{status === "set" ? "✓" : status === "default" ? "◐" : "!"}</span>
  );
  return <Badge variant={variant} label={secretStatusLabel(status)} icon={icon} />;
}
