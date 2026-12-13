/**
 * Local Host runtime building blocks shared by the Chat Host and other local
 * Host implementations.
 *
 * This surface owns local-machine assembly concerns such as model profiles,
 * capabilities, Toolkit runtimes, configuration, and checkpoints. It must not
 * import a concrete Host (Chat or Studio) or an optional Studio module.
 */
export { buildModel, buildHostModels, incompleteToolResponse, resolveLlmGenerationReserveTokens } from './agent/agentModels';
export type { HostModelGenerationOptions } from './agent/agentModels';
export {
  createResidentPetHost,
  createResidentPetInteraction,
  createResidentPetRuntime,
  createResidentPetSessions,
  PetSessionNotFoundError,
  PetSessionReviewRefusedError,
  ResidentPetCoordinator,
} from './residentPetHost';
export type {
  AgentSessionPeer,
  CreateResidentPetHostOptions,
  CreateResidentPetRuntimeOptions,
  PetSessionPort,
  PetSessionReviewRequest,
  ResidentPetCoordinatorOptions,
  ResidentPetHost,
  ResidentPetInteraction,
  ResidentPetRuntime,
} from './residentPetHost';
export { createExploreCapability } from './capabilities/explore/index';
export { loadCapabilityDirectory } from './capabilityLoader';
export { HostCapabilityCatalog } from './hostCapabilityCatalog';
export type {
  CapabilityCatalogSnapshot,
  SharedHostCapability,
} from './hostCapabilityCatalog';
export { FileSaver } from './fileSaver';
export { HostCapabilityAssembly } from './hostCapabilityAssembly';
export { createHostArtifactStore } from './artifacts';
export type { ArtifactStore } from '@pinpawo-toolkit/artifacts';
export { MAX_ARTIFACT_BYTES } from '@pinpawo-toolkit/artifacts';
export { loadPetDocumentFile } from './config/petDocument';
export type {
  HostCapabilityAssemblyInitOptions,
  HostCapabilityAssemblyOptions,
} from './hostCapabilityAssembly';
export type { LoadedCapability } from './capabilityLoader';
export type { LocalModelProfileRegistry } from './config/llmConfig';
export {
  buildHostRuntimeConfig,
  resolveHostCheckpointPath,
} from './config/runtimeConfig';
export type { HostRuntimeConfig } from './config/runtimeConfig';
export type {
  HostToolkitInventoryStore,
  ToolkitDefinitionSource,
} from './toolkits/toolkitInventory';

export { resolveHostExecutionConfig } from './config/hostExecutionConfig';
export type { HostExecutionConfig } from './config/hostExecutionConfig';

export {
  loadPetConfigs,
  loadPetDocument,
  petConfigSchema,
  PET_DOCUMENT_FILE_NAME,
  resolvePetCapabilityDirectory,
  resolveSharedCapabilityDirectory,
  resolvePetDocumentPath,
} from './config/petConfig';
export type { PetConfig } from './config/petConfig';
export { isSafePetPathSegment } from './petId';

export { allocatePetSessionId } from './session/tuiSessionRegistry';

export type { PetCredentialSource } from './host/petCredentials';

export { snapshotInvocationContextResult } from './host/invocationSystemContext';
export { createResidentWork } from './host/residentWork';
export type { ResidentHooks, TurnObserver, ReviewTarget } from './host/residentWork';
export type { HostTurnOutcome } from './agent/serverChatHandler';
export type { GateSnapshot, QueuedOperation } from './host/contracts';
export { snapshotInvocationContext } from './host/invocationSystemContext';
export type { InvocationContextResult, InvocationInputContext } from './host/invocationSystemContext';
