import { Badge } from "@astryxdesign/core";
import type { PublicDeployRunStatus } from "@dldc/deployer-api";
import { deployRunStatusLabel } from "../format.ts";

export function DeployRunStatusBadge({ status }: { status: PublicDeployRunStatus }) {
  const variant = status === "success" ? "success" : status === "failed" ? "error" : "info";
  const icon = (
    <span aria-hidden="true">{status === "success" ? "✓" : status === "failed" ? "✕" : "…"}</span>
  );
  return <Badge variant={variant} label={deployRunStatusLabel(status)} icon={icon} />;
}
