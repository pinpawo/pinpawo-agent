import type { DelegationMessageScope } from '../metadata';

/** Final Worker output. Its main ToolMessage owns the address for lookup. */
export type DelegationDelivery = {
  readonly scope: DelegationMessageScope;
  readonly task: string;
  readonly text: string;
};
