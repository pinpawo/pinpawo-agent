import type { JsonObject } from './json';
import {
  hasOnlyKeys,
  isJsonObject,
  isJsonValue,
  readNonEmptyString,
} from './json';
import { isOperationSummary, type ReceivedOperationSummary } from './operation';

/** Current schema emitted for the public human-review boundary. */
export const HUMAN_REVIEW_REQUEST_SCHEMA_VERSION = 3 as const;

export type HumanReviewView =
  | { kind: 'plain'; title?: string; body: string }
  | { kind: 'markdown'; title?: string; body: string }
  /** A tool call as its toolkit summarized it; see {@link OperationSummary}. */
  | ({ kind: 'operation'; title?: string } & ReceivedOperationSummary);

export type HumanReviewOptionInput = {
  kind: 'text';
  key: 'message';
  label?: string;
  placeholder?: string;
  required?: boolean;
  multiline?: boolean;
};

/** A user-visible option. Runtime decisions and effects are deliberately absent. */
export type HumanReviewOption = {
  id: string;
  label: string;
  description?: string;
  variant?: 'primary' | 'normal' | 'danger';
  input?: HumanReviewOptionInput;
  /** Eligible for the client’s bulk rejection shortcut. */
  rejectAll?: true;
};

/** A transport-neutral request for a human decision. */
export type HumanReviewRequest = {
  interactionId: string;
  schemaVersion: typeof HUMAN_REVIEW_REQUEST_SCHEMA_VERSION;
  view: HumanReviewView;
  options: HumanReviewOption[];
};

/** The human's selection. Effects remain authoritative inside the runtime. */
export type HumanReviewResponse = {
  interactionId: string;
  selectedOptionId: string;
  input?: JsonObject;
};

export type HumanReviewBatchResponse = {
  responses: HumanReviewResponse[];
};

export function isHumanReviewView(value: unknown): value is HumanReviewView {
  if (!isJsonObject(value)) return false;
  const titleIsValid = value.title === undefined || typeof value.title === 'string';
  if (value.kind === 'plain' || value.kind === 'markdown') {
    return hasOnlyKeys(value, ['kind', 'title', 'body'])
      && titleIsValid
      && typeof value.body === 'string';
  }
  if (value.kind === 'operation') {
    const { kind: _kind, title: _title, ...summary } = value;
    return titleIsValid && isOperationSummary(summary);
  }
  return false;
}

export function isHumanReviewOptionInput(value: unknown): value is HumanReviewOptionInput {
  return isJsonObject(value)
    && hasOnlyKeys(value, ['kind', 'key', 'label', 'placeholder', 'required', 'multiline'])
    && value.kind === 'text'
    && value.key === 'message'
    && (value.label === undefined || typeof value.label === 'string')
    && (value.placeholder === undefined || typeof value.placeholder === 'string')
    && (value.required === undefined || typeof value.required === 'boolean')
    && (value.multiline === undefined || typeof value.multiline === 'boolean');
}

// Responses normalize surrounding whitespace. Two choices must never
// resolve to the same ID after normalization.
export function hasValidReviewOptionIds(options: readonly { id: string }[]): boolean {
  const seen = new Set<string>();
  for (const { id } of options) {
    if (!id || id.trim() !== id || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function isHumanReviewOption(value: unknown): value is HumanReviewOption {
  return isJsonObject(value)
    && hasOnlyKeys(value, ['id', 'label', 'description', 'variant', 'input', 'rejectAll'])
    && readNonEmptyString(value.id) !== null
    && typeof value.label === 'string'
    && (value.description === undefined || typeof value.description === 'string')
    && (
      value.variant === undefined
      || value.variant === 'primary'
      || value.variant === 'normal'
      || value.variant === 'danger'
    )
    && (value.input === undefined || isHumanReviewOptionInput(value.input))
    && (value.rejectAll === undefined || (value.rejectAll === true && value.input === undefined));
}

export function parseHumanReviewRequest(value: unknown): HumanReviewRequest | null {
  if (!isJsonObject(value) || !hasOnlyKeys(value, ['interactionId', 'schemaVersion', 'view', 'options'])) {
    return null;
  }
  const interactionId = readNonEmptyString(value.interactionId);
  if (
    interactionId === null
    || value.schemaVersion !== HUMAN_REVIEW_REQUEST_SCHEMA_VERSION
    || !isHumanReviewView(value.view)
    || !Array.isArray(value.options)
    || value.options.length === 0
    || !value.options.every(isHumanReviewOption)
    || !hasValidReviewOptionIds(value.options)
  ) {
    return null;
  }
  return {
    interactionId,
    schemaVersion: value.schemaVersion,
    view: value.view,
    options: value.options,
  };
}

export function isHumanReviewRequest(value: unknown): value is HumanReviewRequest {
  return parseHumanReviewRequest(value) !== null;
}

export function parseHumanReviewResponse(value: unknown): HumanReviewResponse | null {
  if (!isJsonObject(value) || !hasOnlyKeys(value, ['interactionId', 'selectedOptionId', 'input'])) {
    return null;
  }
  const interactionId = readNonEmptyString(value.interactionId);
  const selectedOptionId = readNonEmptyString(value.selectedOptionId);
  if (
    interactionId === null
    || selectedOptionId === null
    || (value.input !== undefined && (!isJsonObject(value.input) || !isJsonValue(value.input)))
  ) {
    return null;
  }
  return {
    interactionId,
    selectedOptionId,
    ...(value.input !== undefined ? { input: value.input as JsonObject } : {}),
  };
}

export function isHumanReviewResponse(value: unknown): value is HumanReviewResponse {
  return parseHumanReviewResponse(value) !== null;
}

export function parseHumanReviewBatchResponse(value: unknown): HumanReviewBatchResponse | null {
  if (!isJsonObject(value) || !hasOnlyKeys(value, ['responses']) || !Array.isArray(value.responses)) {
    return null;
  }
  const responses = value.responses.map(parseHumanReviewResponse);
  return responses.length > 0 && responses.every((response) => response !== null)
    ? { responses: responses as HumanReviewResponse[] }
    : null;
}
