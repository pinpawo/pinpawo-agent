import type { DelegationMessageScope } from '../metadata';

/** Execution evidence, independent of provider messages and task acceptance. */
export type DelegationDelivery = {
  readonly id: string;
  readonly scope: DelegationMessageScope;
  readonly task: string;
  readonly text: string;
};
