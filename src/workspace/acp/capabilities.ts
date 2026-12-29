// Reads what an agent offers from its answers. Everything is optional: a missing capability means "not supported".
import { AcpError } from './errors.ts';
import type { AcpCapabilities, AcpModel, AcpSessionInfo } from './types.ts';

/** The protocol versions this client speaks. */
export const SUPPORTED_PROTOCOL = 1;

const yes = (v: unknown): boolean => v === true || (typeof v === 'object' && v !== null);

export function readCapabilities(init: any): AcpCapabilities {
  const version = Number(init?.protocolVersion);
  if (version !== SUPPORTED_PROTOCOL) {
    throw new AcpError('incompatible', `The agent speaks ACP version ${Number.isFinite(version) ? version : 'unknown'}; this copy of Agent Monitor speaks version ${SUPPORTED_PROTOCOL}. Update whichever is older.`);
  }
  const c = init.agentCapabilities ?? {};
  const s = c.sessionCapabilities ?? {};
  return {
    protocolVersion: version,
    agentName: typeof init.agentInfo?.title === 'string' ? init.agentInfo.title : typeof init.agentInfo?.name === 'string' ? init.agentInfo.name : undefined,
    agentVersion: typeof init.agentInfo?.version === 'string' ? init.agentInfo.version : undefined,
    loadSession: c.loadSession === true,
    resumeSession: yes(s.resume),
    listSessions: yes(s.list),
    closeSession: yes(s.close),
    deleteSession: yes(s.delete),
    forkSession: yes(s.fork),
    images: c.promptCapabilities?.image === true,
    authMethods: (Array.isArray(init.authMethods) ? init.authMethods : []).filter((m: any) => typeof m?.id === 'string').map((m: any) => ({ id: m.id, name: String(m.name ?? m.id) })),
  };
}

export function readSession(r: any, sessionId?: string): AcpSessionInfo {
  const id = typeof r?.sessionId === 'string' ? r.sessionId : sessionId;
  if (!id) throw new AcpError('agent_error', 'The agent started a session without an id.');
  const option = (key: string) => (Array.isArray(r?.configOptions) ? r.configOptions : []).find((o: any) => o?.id === key || o?.category === key);
  let models: AcpModel[] = (Array.isArray(r?.models?.availableModels) ? r.models.availableModels : [])
    .filter((m: any) => typeof m?.modelId === 'string')
    .map((m: any) => ({ id: m.modelId, label: String(m.name ?? m.modelId) }));
  const modelOption = option('model');
  if (!models.length && Array.isArray(modelOption?.options)) {
    models = modelOption.options.filter((o: any) => typeof o?.value === 'string').map((o: any) => ({ id: o.value, label: String(o.name ?? o.value) }));
  }
  const values = (o: any): string[] => (Array.isArray(o?.options) ? o.options : []).map((x: any) => x?.value).filter((x: unknown) => typeof x === 'string');
  const modeOption = option('mode');
  const modes = Array.isArray(r?.modes?.availableModes) ? r.modes.availableModes.map((m: any) => m?.id).filter((x: unknown): x is string => typeof x === 'string') : values(modeOption);
  const effortOption = option('thought_level');
  return {
    sessionId: id,
    models,
    currentModel: r?.models?.currentModelId ?? modelOption?.currentValue ?? undefined,
    modes,
    currentMode: r?.modes?.currentModeId ?? modeOption?.currentValue ?? undefined,
    ...(effortOption ? { efforts: values(effortOption), currentEffort: effortOption.currentValue ?? undefined } : {}),
    meta: r?._meta && typeof r._meta === 'object' ? r._meta : undefined,
  };
}
