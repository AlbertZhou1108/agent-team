import type {
  HostCapabilitiesSummary,
  HostModelCatalog,
  PanelAccess,
  PanelAgentState,
} from '@/shared/api/raw-types';

export type { PanelAccess };

export interface PanelAgentForm {
  name: string;
  host: string;
  model_provider: string;
  model: string;
  reasoning_effort: string;
  workspace: string;
  access: PanelAccess;
  approvalMode?: 'auto' | 'ask';
}

export interface AvailableHost {
  host: string;
  catalog: HostModelCatalog;
  capabilities?: HostCapabilitiesSummary;
}

export type PanelTeam = PanelAgentState['teams'][number];
export type PanelUnknownTurn = PanelAgentState['unknown'][number];
