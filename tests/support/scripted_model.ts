import { OpenAiFixture } from './openai.js';
import type { Step } from './openai.js';

const RETRY_MARKER = 'Recovery attempt';
const FAILING_INPUT = 'Fail this turn';

interface FunctionToolDefinition {
  name: string;
}

/** Deterministic answers for the Bruno collection. The model name selects the behavior, so a request shows what it tests. */
export class ScriptedModel {
  static create(): OpenAiFixture {
    return new OpenAiFixture((body) => this.selectStep(body));
  }

  private static selectStep(body: Record<string, unknown>): Step {
    const input = JSON.stringify(body.input);
    switch (body.model) {
      case 'bruno-fixture-model':
      case 'bruno-echo':
        return { text: 'Completed by the local fixture', chunk_size: 8 };
      case 'bruno-structured':
        return { text: '{"answer":"durable","confident":true}' };
      case 'bruno-invalid-output':
        return { text: '{"answer":1}' };
      case 'bruno-retry-once':
        return String(body.instructions).includes(RETRY_MARKER) ? { text: 'Recovered' } : this.failRequest();
      case 'bruno-unavailable':
        return this.failRequest();
      case 'bruno-tool-caller':
        return input.includes('function_call_output') ? { text: 'Used the tool' } : this.callFirstTool(body);
      case 'bruno-session':
        return this.answerTurn(body.input);
      default:
        return { text: 'Unknown fixture model' };
    }
  }

  // The provider never answers, so the outcome is unknown and the attempt can be retried.
  private static failRequest(): Step {
    return {
      before: async () => {
        throw new Error('The fixture provider is unavailable');
      },
    };
  }

  /** Calls an MCP tool twice, so that its invocations fill more than one page. A delegate is called once. */
  private static callFirstTool(body: Record<string, unknown>): Step {
    const [tool] = body.tools as FunctionToolDefinition[];
    const name = tool?.name ?? '';
    const inputs = name.startsWith('tool_') ? ['first', 'second'] : ['summarize'];
    return {
      calls: inputs.map((input) => ({ name, arguments: JSON.stringify({ input }), call_id: `call_${input}` })),
    };
  }

  /** Reports how much of the conversation it received. */
  private static answerTurn(input: unknown): Step {
    const items: unknown[] = Array.isArray(input) ? input : [{ role: 'user', content: input }];
    const messages = items.filter((item) => JSON.stringify(item).includes('"role":"user"'));
    if (JSON.stringify(messages.at(-1)).includes(FAILING_INPUT)) {
      return this.failRequest();
    }
    return { text: `User messages: ${messages.length}` };
  }
}
