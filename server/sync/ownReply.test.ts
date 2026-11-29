import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_OWNER } from '../classify/test-helpers.js';
import { ownWords, createOwnReplyAi, type OwnReplyAi } from '../classify/ownReply.js';
import type { Repo } from '../contracts.js';
import { openDb } from '../db/db.js';
import { createRepo } from '../db/repo.js';
import { createOwnReplyJudge } from './ownReply.js';

const tokens = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe('ownWords', () => {
  it('keeps what I wrote, not what I quoted, pasted or hid', () => {
    const body = '> will you fix this?\nand this lazy line\n\nDone now.\n```\nI will look later\n```\n<!-- later -->';
    expect(ownWords(body)).toBe('Done now.');
  });
});

describe('own reply judge', () => {
  let repo: Repo;
  let ai: ReturnType<typeof vi.fn<OwnReplyAi>>;
  const judge = () => createOwnReplyJudge({ repo, ai, log: () => {} });
  const configure = () => repo.updateSettings({ llm: { ...repo.getSettings().llm, apiKey: 'k' }, owner: SAMPLE_OWNER });

  beforeEach(() => {
    repo = createRepo(openDb(':memory:'), () => new Date('2026-11-29T12:00:00.000Z'));
    ai = vi.fn<OwnReplyAi>().mockResolvedValue({ stillToDo: true, tokens });
  });

  it('clears on any reply when no model is configured', async () => {
    expect(await judge()('Will look tomorrow')).toBe(true);
    expect(ai).not.toHaveBeenCalled();
  });

  it('follows the model, and charges the call', async () => {
    configure();
    expect(await judge()('Will look tomorrow')).toBe(false);
    ai.mockResolvedValue({ stillToDo: false, tokens });
    expect(await judge()('Fixed in main')).toBe(true);
    expect(repo.spend.todayUsd()).toBeGreaterThan(0);
  });

  it('keeps the item when the model cannot answer or the budget is gone', async () => {
    configure();
    ai.mockRejectedValue(new Error('offline'));
    expect(await judge()('Fixed in main')).toBe(false);
    repo.spend.add('suggest', 1_000_000_000);
    ai.mockClear();
    expect(await judge()('Fixed in main')).toBe(false);
    expect(ai).not.toHaveBeenCalled();
  });

  it('sends only my own words to the model and reads its verdict', async () => {
    let sent = '';
    const fetchImpl = (async (_u: unknown, init: RequestInit) => {
      sent = String(init.body);
      return new Response(
        JSON.stringify({
          content: [{ type: 'tool_use', input: { still_to_do: false } }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    }) as typeof fetch;
    const r = await createOwnReplyAi({ fetchImpl })('a <b> reply', 'k', 'claude-haiku-5-5');
    expect(r.stillToDo).toBe(false);
    expect(sent).toContain('a &lt;b&gt; reply');
  });
});
