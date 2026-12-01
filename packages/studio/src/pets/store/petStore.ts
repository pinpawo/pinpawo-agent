import type { StudioPet } from '../../types';

/** One credential of a Pet; the value is stored only as an encrypted envelope. */
export type PetCredentialRow = {
  petId: string;
  envName: string;
  encryptedValue: string;
  updatedAt: string;
};

export type PetRow = StudioPet & { responsibility?: string };

export function publicPet({ responsibility: _responsibility, ...pet }: PetRow): StudioPet {
  return pet;
}


/**
 * Pet instance persistence. Data operations only; the rules (id format, which
 * definitions exist, assembling the runtime) belong to the registry above it.
 */
export interface PetStore {
  /** Runs `work` atomically against the store it is given; nested calls join the outer transaction. */
  transaction<T>(work: (store: PetStore) => Promise<T>): Promise<T>;
  /** Inserts the Pet; returns false when the id is already taken. */
  createPet(row: PetRow): Promise<boolean>;
  /** Temporary closure never deletes identity, credentials or history. */
  closePet(petId: string, closedAt: string): Promise<void>;
  reopenPet(petId: string): Promise<void>;
  /** A permanent tombstone; identity, credentials and history remain stored. */
  removePet(petId: string, removedAt: string): Promise<void>;
  getPet(petId: string): Promise<PetRow | undefined>;
  /** In creation order. */
  listPets(): Promise<PetRow[]>;
  renamePet(petId: string, name: string): Promise<void>;
  /** By variable name. */
  listCredentials(petId: string): Promise<PetCredentialRow[]>;
  /** Inserts or replaces one variable. */
  setCredential(row: PetCredentialRow): Promise<void>;
  /** Returns false when the variable was not set. */
  deleteCredential(petId: string, envName: string): Promise<boolean>;
}
