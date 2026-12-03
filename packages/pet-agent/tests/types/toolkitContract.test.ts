import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import type { NamedStructuredTool, ToolReviewPolicy } from '../../src/types/toolkit';
import {
  defineToolkit,
  evaluateToolkitAvailability,
  filterAvailableToolkits,
  TOOLKIT_REVIEW_GUIDANCE_FIELD_MAX_CHARS,
  validateToolkitDefinition,
} from '../../src/types/toolkit';

function mockTool<const TName extends string>(name: TName): NamedStructuredTool<TName> {
  return tool(async () => 'ok', {
    name,
    description: `${name} test tool`,
    schema: z.object({}),
  }) as NamedStructuredTool<TName>;
}

const alphaTool = mockTool('alpha_tool');
const betaTool = mockTool('beta_tool');

const reviewPolicy = {
  request: () => null,
} satisfies ToolReviewPolicy;

test('defineToolkit rejects duplicate tool names at runtime', () => {
  assert.throws(
    () => defineToolkit({
      name: 'duplicate_tools',
      description: 'Duplicate tool names should fail fast.',
      tools: [{ tool: alphaTool }, { tool: alphaTool }] as const,
    }),
    /duplicate tool "alpha_tool"/,
  );
});

test('defineToolkit requires tools or non-blank instructions', () => {
  for (const instructions of [undefined, '', ' \n\t ']) {
    assert.throws(() => defineToolkit({
      name: 'empty_tools',
      description: 'An empty toolkit contributes nothing.',
      tools: [],
      instructions,
    }), /must define at least one tool or non-empty instructions/);
  }
});

test('defineToolkit accepts instructions without tools and preserves their content', () => {
  const instructions = ` \n${randomUUID()}\n `;
  const toolkit = defineToolkit({
    name: 'context', description: 'Execution context.', tools: [], instructions,
  });
  assert.deepEqual(toolkit.tools, []);
  assert.equal(toolkit.instructions, instructions);
});

test('Toolkit result getters are optional functions and remain bound to their definition', () => {
  for (const getResult of [null, 1, 'result', [], {}]) {
    assert.throws(() => validateToolkitDefinition({
      name: 'invalid_result_getter', description: 'Project results.', tools: [], instructions: 'Collect results.', getResult,
    } as never), /Toolkit "invalid_result_getter" getResult must be a function/);
  }
  const getResult = () => ({ deliverables: [] });
  const toolkit = defineToolkit({ name: 'results', description: 'Project results.', tools: [],
    instructions: 'Collect results.', getResult });
  assert.strictEqual(toolkit.getResult, getResult);
});

test('instructions-only toolkits still require an array and string instructions', () => {
  for (const tools of [undefined, null, {}]) {
    assert.throws(() => validateToolkitDefinition({
      name: 'context', description: 'Execution context.', tools, instructions: 'context',
    } as never), /tools must be an array/);
  }
  for (const instructions of [null, 42, [], {}]) {
    assert.throws(() => validateToolkitDefinition({
      name: 'context', description: 'Execution context.', tools: [], instructions,
    } as never), /instructions must be a string/);
  }
});

test('toolkit registration rejects oversized review guidance', () => {
  const oversized = 'x'.repeat(TOOLKIT_REVIEW_GUIDANCE_FIELD_MAX_CHARS + 1);

  assert.throws(
    () => defineToolkit({
      name: 'oversized_review_guidance',
      description: 'Invalid review guidance.',
      tools: [{ tool: alphaTool }],
      reviewGuidance: {
        allow: oversized,
        ask: 'Ask for risky operations.',
      },
    }),
    /review guidance allow exceeds 2000 characters/,
  );

  assert.throws(
    () => validateToolkitDefinition({
      name: 'runtime_registered_toolkit',
      description: 'Plugin-style toolkit definition.',
      tools: [{ tool: alphaTool }],
      reviewGuidance: {
        allow: 'Allow routine operations.',
        ask: oversized,
      },
    }),
    /review guidance ask exceeds 2000 characters/,
  );
});

test('toolkit registration rejects malformed static contract fields', () => {
  assert.throws(
    () => validateToolkitDefinition({
      name: 'dynamic_instructions',
      description: 'Toolkit instructions must already be resolved.',
      tools: [{ tool: alphaTool }],
      instructions: ['not', 'a', 'document'],
    } as never),
    /instructions must be a string/,
  );

  assert.throws(
    () => validateToolkitDefinition({
      name: 'invalid_review',
      description: 'Review policies must be bound to one ToolDefinition.',
      tools: [{ tool: alphaTool, review: {} }],
    } as never),
    /review must define request\(\)/,
  );

  assert.throws(
    () => validateToolkitDefinition({
      name: 'non_executable_tool',
      description: 'A name alone is not a StructuredTool.',
      tools: [{ tool: { name: 'noop' } }],
    } as never),
    /must be an executable StructuredTool/,
  );

  assert.throws(
    () => validateToolkitDefinition({
      name: 'invalid_operation_callback',
      description: 'Operation callbacks must be callable.',
      tools: [{
        tool: alphaTool,
        operation: { summarize: 1 },
      }],
    } as never),
    /operation\.summarize must be a function/,
  );

  for (const [requires, message] of [
    [[], /requires must be an object/],
    [{ shell: null }, /requires\.shell must be an object/],
    [{ shell: { contract: ' ', version: 1, session: 'agent-session' } }, /requires\.shell\.contract must not be empty/],
    [{ shell: { contract: 'pinpawo.shell-rs', version: 0, session: 'agent-session' } }, /requires\.shell\.version must be a positive integer/],
    [{ shell: { contract: 'pinpawo.shell-rs', version: 1, session: 'run' } }, /requires\.shell\.session must be "agent-session"/],
  ] as const) {
    assert.throws(
      () => validateToolkitDefinition({
        name: 'invalid_requirement',
        description: 'RS requirements must be well formed.',
        tools: [{ tool: alphaTool }],
        requires,
      } as never),
      message,
    );
  }
  // A well-formed declaration is accepted and carried through unchanged: the
  // framework validates its shape only and never interprets it.
  const requires = { shell: { contract: 'pinpawo.shell-rs', version: 1, session: 'agent-session' } } as const;
  assert.equal(defineToolkit({
    name: 'declares_rs',
    description: 'Declares one RS dependency.',
    tools: [{ tool: alphaTool }],
    requires,
  }).requires, requires);

  assert.throws(
    () => validateToolkitDefinition({
      name: 'invalid_review_callback',
      description: 'Optional review callbacks must be callable.',
      tools: [{
        tool: alphaTool,
        review: {
          request: () => null,
          authorization: {
            buildMatcher: 1,
          },
        },
      }],
    } as never),
    /review\.authorization\.buildMatcher must be a function/,
  );

  assert.throws(
    () => validateToolkitDefinition({
      name: 'invalid_quick_approval',
      description: 'Quick approval must be callable.',
      tools: [{
        tool: alphaTool,
        review: {
          request: () => null,
          canAutoApprove: true,
        },
      }],
    } as never),
    /review\.canAutoApprove must be a function/,
  );

  assert.throws(
    () => validateToolkitDefinition({
      name: 'empty_authorization',
      description: 'Authorization must select one strategy.',
      tools: [{
        tool: alphaTool,
        review: {
          request: () => null,
          authorization: {},
        },
      }],
    } as never),
    /must define buildMatcher\(\)/,
  );
});

test('defineToolkit keeps implementation, operation, and review in one ToolDefinition', () => {
  const toolkit = defineToolkit({
    name: 'valid_toolkit',
    description: 'Valid toolkit contract.',
    tools: [
      {
        tool: alphaTool,
        operation: { title: 'Alpha' },
      },
      {
        tool: betaTool,
        review: reviewPolicy,
      },
    ] as const,
    reviewGuidance: {
      allow: 'Allow alpha operations when explicitly requested.',
      ask: 'Ask before beta operations that delete data.',
    },
  });

  assert.deepEqual(
    toolkit.tools.map((definition) => definition.tool.name),
    ['alpha_tool', 'beta_tool'],
  );
  assert.equal(toolkit.tools[0].operation?.title, 'Alpha');
  assert.equal(toolkit.tools[1].review, reviewPolicy);
  assert.deepEqual(toolkit.reviewGuidance, {
    allow: 'Allow alpha operations when explicitly requested.',
    ask: 'Ask before beta operations that delete data.',
  });
});

test('filterAvailableToolkits excludes unavailable and failed checks for one generation', async () => {
  const available = defineToolkit({
    name: 'available',
    description: 'Available Toolkit.',
    tools: [{ tool: alphaTool }],
    availability: async () => ({ available: true }),
  });
  const unavailable = defineToolkit({
    name: 'unavailable',
    description: 'Unavailable Toolkit.',
    tools: [{ tool: betaTool }],
    availability: () => ({ available: false, reason: 'offline' }),
  });
  const failed = defineToolkit({
    name: 'failed',
    description: 'Failed availability check.',
    tools: [{ tool: betaTool }],
    availability: () => {
      throw new Error('check failed');
    },
  });

  assert.deepEqual(
    (await filterAvailableToolkits([available, unavailable, failed]))
      .map(({ name }) => name),
    ['available'],
  );
  assert.deepEqual(await evaluateToolkitAvailability(failed), {
    available: false,
    reason: 'check failed',
  });
});

test('toolkit modality validation accepts native PDF requirements and rejects unknown formats', () => {
  const toolkit = defineToolkit({ name: 'pdf', description: 'Read native PDFs.',
    tools: [{ tool: alphaTool, requiresInputModalities: ['file'] }],
  });
  assert.deepEqual(toolkit.tools[0].requiresInputModalities, ['file']);
  for (const requiresInputModalities of [[], ['audio'], ['text', 'video'], 'file']) {
    assert.throws(() => validateToolkitDefinition({ name: 'invalid', description: 'Invalid modalities.',
      tools: [{ tool: alphaTool, requiresInputModalities }],
    } as never), /requiresInputModalities must contain supported modalities/);
  }
});
