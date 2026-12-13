import type { PetDispatchPort } from './dispatch/contracts';
import type { PetSessionPort } from 'pinpawo/host-runtime';

/** A Pet definition this Studio may create Pets from: how a Pet works, not who it is. */
export type StudioPetDefinition = {
  definitionId: string;
  /** The definition's default display name. */
  name: string;
  /** Whether an instance can replace this definition's default responsibility. */
  supportsResponsibilityOverride?: boolean;
};

/** One Pet instance as Studio records it. Its `petId` is the only id work is addressed to. */
export type StudioPet = {
  petId: string;
  definitionId: string;
  /** Immutable owner. A definition may have separate instances in other Channels. */
  channelId: string;
  /** Temporarily unavailable; reopen preserves the same instance. */
  closedAt?: string;
  /** Permanent tombstone; the identity is never reused. */
  removedAt?: string;
  /** Display only; never used to address the Pet. */
  name: string;
  createdAt: string;
};

/** Studio-owned metadata used to target a currently live resident Pet. */
export type StudioPetRegistration = Pick<StudioPet, 'petId' | 'name' | 'definitionId' | 'channelId' | 'createdAt'>;

/**
 * What the composing Host returns for one assembled Pet. Studio core keeps
 * only the dispatch and session ports and closes the runtime when Studio
 * shuts down.
 */
export type StudioPetRuntime = {
  dispatch: PetDispatchPort;
  /** Read-only exact-session access. All actions go through dispatch. */
  sessions?: Pick<PetSessionPort, 'history' | 'snapshot' | 'observe'>;
  close: () => Promise<void>;
};

/** Build the runtime for one Pet from its definition. Called once per Pet per Studio run. */
export type StudioPetAssembler = (pet: StudioPetRegistration & { responsibility?: string }) => Promise<StudioPetRuntime>;
