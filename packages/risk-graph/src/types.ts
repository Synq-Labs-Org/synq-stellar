import type { DependencyKind, NodeKind } from "@sync-stellar/plugin-sdk";

export type { Dependency, DependencyKind, ExposureReport, NodeKind, Underlying } from "@sync-stellar/plugin-sdk";

export interface Entity {
  readonly kind: NodeKind | DependencyKind;
  readonly id: string;
}
