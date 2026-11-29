import { ownerProfileComplete } from '../../shared/owner.js';
import { costMicros } from '../classify/anthropic.js';
import { ownWords, type OwnReplyAi } from '../classify/ownReply.js';
import { LlmError, type LlmTokens, type Repo } from '../contracts.js';
import { overDailyCap } from '../suggest/worker.js';

/**
 * Decides whether my newest comment on a GitHub item means it can leave the inbox. Replying clears it, as on YouTube;
 * where model features are on, the model may veto that for comments like "I'll look at this later". When they are on
 * but cannot answer (budget spent, call failed) the item is kept: leaving it is the mistake that costs nothing.
 */
export function createOwnReplyJudge(deps: {
  repo: Pick<Repo, 'getSettings' | 'spend' | 'usage'>;
  ai?: OwnReplyAi;
  log?: (msg: string, err?: unknown) => void;
}): (body: string) => Promise<boolean> {
  const { repo, ai } = deps;
  const log = deps.log ?? ((m: string, e?: unknown) => console.warn(m, e instanceof Error ? e.message : (e ?? '')));

  const record = (clear: boolean, model: string, tokens: LlmTokens | null): boolean => {
    const micros = tokens ? costMicros(model, tokens) : 0;
    // The cap's ledger first and on its own: an analytics failure must not make a call free.
    if (micros > 0) repo.spend.add('snooze_ai', micros);
    try {
      repo.usage.add({
        [clear ? 'own_reply.cleared' : 'own_reply.kept']: 1,
        ...(micros > 0 ? { 'snooze_ai.cost_micros': micros } : {}),
      });
    } catch (e) {
      log('usage counter failed', e);
    }
    return clear;
  };

  return async (body) => {
    const { llm, owner } = repo.getSettings();
    const text = ownWords(body);
    if (!ai || !llm.apiKey || !ownerProfileComplete(owner) || !text) return record(true, llm.model, null);
    if (overDailyCap(repo)) return record(false, llm.model, null);
    try {
      const r = await ai(text, llm.apiKey, llm.model);
      return record(!r.stillToDo, llm.model, r.tokens);
    } catch (e) {
      log('could not judge a reply', e);
      return record(false, llm.model, e instanceof LlmError ? (e.tokens ?? null) : null);
    }
  };
}
