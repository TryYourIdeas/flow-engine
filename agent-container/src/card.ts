import type { AgentCard } from '@a2a-js/sdk'
import type { Config } from './config.js'

const MODES = ['text/plain', 'application/json']

/** The card never holds the prompt, the model, its endpoint or any secret. */
export function buildCard(config: Config): AgentCard {
  return {
    name: config.agentId,
    description: config.description,
    version: config.agentVersion,
    provider: undefined,
    supportedInterfaces: [{ url: `${config.publicBaseUrl}/a2a`, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' }],
    capabilities: { streaming: true, pushNotifications: false, extensions: [] },
    securitySchemes: { bearer: { scheme: { $case: 'httpAuthSecurityScheme', value: { description: '', scheme: 'Bearer', bearerFormat: '' } } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: MODES,
    defaultOutputModes: MODES,
    skills: [
      {
        id: 'run_agent_step',
        name: 'Run agent step',
        description: config.description,
        tags: [`tenant:${config.tenantId}`],
        examples: [],
        inputModes: [],
        outputModes: [],
        securityRequirements: [],
      },
    ],
    signatures: [],
  }
}
