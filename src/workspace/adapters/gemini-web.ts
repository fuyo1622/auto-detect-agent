// The Gemini web app, used by the user's own hands. Google offers no way for another program to use the Gemini app's
// plan, and driving gemini.google.com with its cookies or a hidden browser is not done here. So a turn only prepares
// the question: the engine keeps it as a card, the user sends it in Gemini and pastes the answer back.
// Nothing is running in between, so an answer can come back hours later or after a restart.
import { PROVIDERS } from '../providers.ts';
import type { Capabilities, Profile } from '../types.ts';
import type { AccountStatus, AgentAdapter, ModelInfo, RunInput, RunResult } from './types.ts';

export class GeminiWebAdapter implements AgentAdapter {
  readonly providerId = 'gemini-web' as const;

  capabilities(): Capabilities {
    return PROVIDERS['gemini-web'].capabilities;
  }

  /** The sign-in is in the user's browser, where the workspace can't and doesn't look. */
  async status(profile: Profile): Promise<AccountStatus> {
    return { billing: profile.billingType };
  }

  /** The model is chosen in Gemini itself. */
  async listModels(): Promise<ModelInfo[]> {
    return [];
  }

  async run(input: RunInput): Promise<RunResult> {
    if (input.signal.aborted) return { status: 'interrupted' };
    input.emit({ type: 'web.prompt', text: input.text });
    return { status: 'completed' };
  }

  dispose(): void {}
}
