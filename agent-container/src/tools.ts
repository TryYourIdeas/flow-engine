import type { TokenSource, ToolRegistry } from './types.js'

export const REQUEST_INPUT = 'request_input'
export const DECLINE_REQUEST = 'decline_request'

/** Offered to the model and never executed: calling one is how the agent ends the step. */
export const controlTools: ToolRegistry = {
  list: () => [
    {
      name: REQUEST_INPUT,
      description: 'Ask a person for information you cannot continue without. This ends the step until they answer.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'One clear question.' },
          fields: {
            type: 'array',
            description: 'Optional form fields for the answer.',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                label: { type: 'string' },
                type: { type: 'string', enum: ['string', 'number', 'boolean'] },
                required: { type: 'boolean' },
                helpText: { type: 'string' },
              },
              required: ['key', 'label', 'type', 'required'],
            },
          },
        },
        required: ['question'],
      },
    },
    {
      name: DECLINE_REQUEST,
      description: 'Decline the request. Use when you will not do it.',
      inputSchema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
    },
  ],
}

export const noTokens: TokenSource = { token: async () => null }
