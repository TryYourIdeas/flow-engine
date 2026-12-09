/** Thrown for a variable the state has no value for. The message names the variable, never a value. */
export class PromptVariableError extends Error {
  constructor(readonly variable: string) {
    super(`The prompt uses the variable "${variable}", which has no value`);
    this.name = 'PromptVariableError';
  }
}

// `{{name}}`: letters, digits and `_` for the name, spaces allowed inside the braces.
const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
// A value must not be able to close or open a state tag.
const STATE_TAG = /<(\/?state)/gi;

function render(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Fills the prompt's variables from the flow state in one pass (container
 * design §8): each becomes `<state name="name">value</state>`, with `<` of any
 * `<state` or `</state` in the value written as `&lt;`. Values are never
 * searched for further variables.
 */
export function fillVariables(
  content: string,
  state: Record<string, unknown>,
): string {
  return content.replace(VARIABLE, (_match, name: string) => {
    const value = Object.hasOwn(state, name) ? state[name] : undefined;
    if (value === undefined) throw new PromptVariableError(name);
    const text = render(value).replace(STATE_TAG, '&lt;$1');
    return `<state name="${name}">${text}</state>`;
  });
}
