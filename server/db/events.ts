import type { Statement } from 'better-sqlite3';
import type { Verdict } from '../classify/types.js';
import type { Db } from './db.js';
import { actionOf } from './suggestions.js';

/**
 * Append-only history of what happens to items (table item_events). It exists to become training and evaluation data
 * for a classifier, and history cannot be reconstructed later, so every site that changes an item's state, snooze,
 * or sends a reply, writes one of these in the same transaction as the change.
 *
 * Vocabulary:
 *  - state:        from_value/to_value are item states.
 *  - snooze:       from_value/to_value are the "until" ISO time, null meaning not snoozed (to_value null = unsnooze).
 *                  A snooze by the owner (to_value set) carries meta.bucket ('waiting_on_them' | 'waiting_on_merge' |
 *                  'in_flight' | 'lower_priority') and meta.untilActivity: true when they were chosen; absent means none /
 *                  a plain timed snooze. `until` is then the fallback date. meta.bucketAuto: true is added later when the
 *                  bucket was worked out by the model from a free-text why (see assignSnoozeBucket).
 *                  The wake of an until-activity snooze (source auto, to_value null, meta.reason 'wake') carries
 *                  meta.cause: 'activity' (someone else commented / closed / merged / replied; meta.trigger says which)
 *                  or 'fallback' (the date arrived with no activity: the item is an audit nag), with meta.untilActivity and
 *                  meta.bucket. An unsnooze by hand (source user, to_value null) carries meta.cause 'manual'. A plain timed
 *                  snooze's wake has no cause.
 *  - label_add / label_remove: from when Nudge had user-defined labels (since removed, migration 015). Nothing writes
 *                  them any more; old rows stay as history. The label NAME is in to_value / from_value, id in meta.
 *  - reply:        a reply was sent (YouTube, via the app) or first seen (GitHub, by sync).
 *  - mute/unmute:  a mute rule was added or removed. item_id is the item for `item` rules, '' otherwise (the rule
 *                  covers many items; the ones archived on the spot get their own `state` events from triage).
 *  - undo:         compensates an earlier event (meta.actionId, and meta.originalEventId when it is found). Earlier
 *                  events are never edited or deleted. from_value is what was undone, to_value what was restored.
 *                  meta.original says which kind it compensates ('state' or 'snooze'). Undoing a move back to the inbox
 *                  that also ended a snooze writes a 'snooze' undo (from null to the restored until) for that item, next
 *                  to its 'state' undo if its state moved too.
 *
 * Source says who decided, and matches the state_source the same change writes: `user` is a deliberate action in the
 * UI or API, `auto` a rule the app applied by itself (auto-clear after my reply, snooze wake-ups), `sync` state that
 * came from the remote service (closed or reopened upstream, new comments, ownership changes).
 *
 *  - decision:     what the owner decided about an item, with the context it was decided in (written by the browser via
 *                  POST /api/item-events, in addition to the state/snooze rows the action itself writes).
 *                  to_value is the action as the API call carried it ('done', 'replied', 'inbox', 'snooze',
 *                  'unsnooze'...); from_value is null. meta: { view, rank (0-based position in the list
 *                  on screen, or null), listSize, above (ids of up to 10 items ranked just above that were still
 *                  listed, i.e. passed over), input ('key'|'button'|'palette'|'touch'|'other'), bulk, selectionSize }.
 *  - open:         the owner opened the item's detail. to_value is the view it was opened from; meta: { input,
 *                  dwellMs? } where dwellMs is how long it stayed open (sent on close, dropped under 300 ms).
 *
 * A user state event to `done` carries `meta.reason`: 'done' (the owner dealt with it) or 'no_action' ("no action needed", a
 * dismissal; the stored state is still `done`, with items.done_reason = 'no_action'). A done event with no `reason` was
 * written before dismissals existed and may have meant either. The decision event's `to` is 'dismissed' for the latter.
 *
 * The owner's own actions (source `user`, kinds state/snooze/reply/decision) also carry `suggested` ('reply' | 'act' |
 * 'skip' | 'spam') and `suggestedConfidence` (and `suggestedTurn`, when the model said whose move it was) in meta when the item had an LLM suggestion at that moment, so the hit rate
 * can be measured later, plus `suggestedCategory` and `suggestedPrompt` (the suggestion's category and prompt_version;
 * written since 2026-11-16, absent before). Items with no suggestion, or one flagged as an injection attempt, get none
 * of these keys.
 *
 * The owner's state and reply events also carry `threadSize` (since 2026-11-16): the conversation's size when the owner acted
 * (a GitHub item's `data.comments`, a YouTube thread's total_reply_count; absent for todos and unknown items).
 *
 * Bulk actions: items changed by one triage/snooze action share `meta.actionId` on their state/snooze rows, and the
 * browser's decision rows carry `bulk` and `selectionSize`. The habits report uses either to keep bulk-actioned items
 * out of the one-at-a-time suggestion hit rate (they are reported separately). No event shape changes for this.
 *
 * Not recorded, on purpose: an item's initial state when first seen (a bulk import would write thousands of rows;
 * the arrival time is items.first_seen_at and the first event's from_value says what it was), and the cascade when a
 * item is deleted.
 */
export type EventKind =
  | 'state'
  | 'snooze'
  | 'label_add'
  | 'label_remove'
  | 'reply'
  | 'mute'
  | 'unmute'
  | 'undo'
  | 'decision'
  | 'open'
  | 'missed';
export type EventSource = 'user' | 'auto' | 'sync';

export interface NewItemEvent {
  itemId: string;
  at: string;
  kind: EventKind;
  from?: string | null;
  to?: string | null;
  source: EventSource;
  meta?: Record<string, unknown>;
}

export interface ItemEventRow {
  id: number;
  itemId: string;
  at: string;
  kind: EventKind;
  from: string | null;
  to: string | null;
  source: EventSource;
  meta: Record<string, unknown> | null;
}

export interface Events {
  /** Callers must already be inside the transaction that makes the change, so event and change commit together. */
  record(e: NewItemEvent): void;
  /** Record a state event per item the given UPDATE is about to change; call it just before that UPDATE. */
  recordStateMoves(
    where: string,
    params: unknown[],
    toSql: string,
    source: EventSource,
    at: string,
    meta?: Record<string, unknown>,
  ): void;
  /**
   * The id of the earliest state/snooze event (or only of `kind`) that action wrote for the item, to reference from an
   * undo. A move back to the inbox can write both for one item, and each has its own undo.
   */
  originalEventId(itemId: string, actionId: number, kind?: 'state' | 'snooze'): number | null;
  /**
   * Merge extra context into the meta of the snooze event an action wrote for an item, after the fact (the context
   * comes from a slow lookup that must not hold up the snooze). Existing keys are kept unless the patch names them.
   * Returns false when there is no such event. Nothing else about the event changes.
   */
  mergeSnoozeMeta(itemId: string, actionId: number, patch: Record<string, unknown>): boolean;
}

const SUGGESTION_KINDS: ReadonlySet<EventKind> = new Set(['state', 'snooze', 'reply', 'decision']);
/** First seen this long after it was written: it came in with an import, not as news. As LIVE_LAG_MS in insights. */
const IMPORTED_LAG_MS = 48 * 3_600_000;
const THREAD_SIZE_KINDS: ReadonlySet<EventKind> = new Set(['state', 'reply']);

export function createEvents(db: Db): Events {
  // Prepared lazily: tests (and migrations) build repos around databases that are not at the latest version yet.
  let insert: Statement | undefined;
  let currentSuggestion: Statement | null | undefined;
  let threadSizeStmt: Statement | null | undefined;
  let arrivalStmt: ReturnType<Db['prepare']> | null | undefined;

  /** The suggestion in force for the item, as meta keys; nothing when there is none (or the table is not there yet). */
  function suggestionMeta(itemId: string): Record<string, unknown> {
    if (currentSuggestion === undefined) {
      try {
        currentSuggestion = db.prepare(
          `SELECT verdict, confidence, turn, category, prompt_version FROM suggestions
            WHERE item_id = ? AND injection_attempt = 0`,
        );
      } catch {
        try {
          currentSuggestion = db.prepare(
            `SELECT verdict, confidence, NULL AS turn, category, prompt_version FROM suggestions
              WHERE item_id = ? AND injection_attempt = 0`,
          ); // a database from before migration 12
        } catch {
          currentSuggestion = null; // a database from before migration 11
        }
      }
    }
    const r = currentSuggestion?.get(itemId) as
      | { verdict: Verdict; confidence: string; turn: string | null; category: string; prompt_version: string }
      | undefined;
    return r
      ? {
          suggested: actionOf(r.verdict, r.turn),
          suggestedConfidence: r.confidence,
          ...(r.turn ? { suggestedTurn: r.turn } : {}),
          // The suggestions table keeps only the current row per item, so what the model called it, and which prompt
          // asked, are kept here or lost (the insights "overridden categories" card reads them).
          ...(r.category ? { suggestedCategory: r.category } : {}),
          ...(r.prompt_version ? { suggestedPrompt: r.prompt_version } : {}),
        }
      : {};
  }

  /**
   * How big the item's conversation was at the moment the owner acted: a GitHub item's comment count, or a YouTube thread's
   * reply count. Only "current size" is stored anywhere else, which drifts after the fact. Todos have no thread.
   */
  function threadSizeMeta(itemId: string): Record<string, unknown> {
    if (threadSizeStmt === undefined) {
      try {
        threadSizeStmt = db.prepare(
          `SELECT i.provider, i.data,
                  (SELECT t.total_reply_count FROM comments c JOIN threads t ON t.id = c.thread_id WHERE c.id = i.id)
                    AS replies
             FROM items i WHERE i.id = ?`,
        );
      } catch {
        threadSizeStmt = null; // a database from before the items table
      }
    }
    const r = threadSizeStmt?.get(itemId) as
      { provider: string; data: string | null; replies: number | null } | undefined;
    if (!r) return {};
    if (r.provider === 'youtube') return typeof r.replies === 'number' ? { threadSize: r.replies } : {};
    if (r.provider === 'github' && r.data) {
      try {
        const d = JSON.parse(r.data) as { comments?: unknown };
        if (typeof d?.comments === 'number') return { threadSize: d.comments };
      } catch {
        // Unreadable data: no size rather than a wrong one.
      }
    }
    return {};
  }

  /**
   * Marks what the owner did to something that came in with an import (catching up on a backlog), so it can be told
   * apart from how they treat news. Kept on the event because history outlives the item.
   */
  function importedMeta(itemId: string): Record<string, unknown> {
    if (arrivalStmt === undefined) {
      try {
        arrivalStmt = db.prepare('SELECT occurred_at, first_seen_at FROM items WHERE id = ?');
      } catch {
        arrivalStmt = null; // a database from before the items table
      }
    }
    const r = arrivalStmt?.get(itemId) as { occurred_at: string; first_seen_at: string } | undefined;
    return r && Date.parse(r.first_seen_at) - Date.parse(r.occurred_at) >= IMPORTED_LAG_MS ? { imported: true } : {};
  }

  function record(e: NewItemEvent): void {
    insert ??= db.prepare(
      'INSERT INTO item_events (item_id, at, kind, from_value, to_value, source, meta) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const mine = e.source === 'user';
    const extra = {
      ...(mine && SUGGESTION_KINDS.has(e.kind) && !(e.meta && 'suggested' in e.meta) ? suggestionMeta(e.itemId) : {}),
      ...(mine && SUGGESTION_KINDS.has(e.kind) ? importedMeta(e.itemId) : {}),
      ...(mine && THREAD_SIZE_KINDS.has(e.kind) && !(e.meta && 'threadSize' in e.meta) ? threadSizeMeta(e.itemId) : {}),
    };
    const meta = Object.keys(extra).length > 0 ? { ...e.meta, ...extra } : e.meta;
    insert.run(e.itemId, e.at, e.kind, e.from ?? null, e.to ?? null, e.source, meta ? JSON.stringify(meta) : null);
  }

  function recordStateMoves(
    where: string,
    params: unknown[],
    toSql: string,
    source: EventSource,
    at: string,
    meta?: Record<string, unknown>,
  ): void {
    const rows = db.prepare(`SELECT id, state AS f, ${toSql} AS t FROM items WHERE ${where}`).all(...params) as {
      id: string;
      f: string;
      t: string;
    }[];
    for (const r of rows) {
      if (r.f !== r.t)
        record({ itemId: r.id, at, kind: 'state', from: r.f, to: r.t, source, ...(meta ? { meta } : {}) });
    }
  }

  function originalEventId(itemId: string, actionId: number, kind?: 'state' | 'snooze'): number | null {
    const kinds = JSON.stringify(kind ? [kind] : ['state', 'snooze']);
    const r = db
      .prepare(
        `SELECT id FROM item_events WHERE item_id = ? AND kind IN (SELECT value FROM json_each(?))
           AND json_extract(meta, '$.actionId') = ? ORDER BY id LIMIT 1`,
      )
      .get(itemId, kinds, actionId) as { id: number } | undefined;
    return r?.id ?? null;
  }

  function mergeSnoozeMeta(itemId: string, actionId: number, patch: Record<string, unknown>): boolean {
    const r = db
      .prepare(
        `SELECT id, meta FROM item_events WHERE item_id = ? AND kind = 'snooze' AND source = 'user'
           AND json_extract(meta, '$.actionId') = ? ORDER BY id LIMIT 1`,
      )
      .get(itemId, actionId) as { id: number; meta: string | null } | undefined;
    if (!r) return false;
    let cur: Record<string, unknown> = {};
    try {
      const v = r.meta ? JSON.parse(r.meta) : {};
      if (v && typeof v === 'object' && !Array.isArray(v)) cur = v as Record<string, unknown>;
    } catch {
      // Unreadable meta: the patch replaces it rather than losing the context.
    }
    db.prepare('UPDATE item_events SET meta = ? WHERE id = ?').run(JSON.stringify({ ...cur, ...patch }), r.id);
    return true;
  }

  return { record, recordStateMoves, originalEventId, mergeSnoozeMeta };
}

/** Writes browser-reported events (decision/open). Unlike `Events.record` these are not part of another change. */
export interface ClientEventStore {
  /** Insert the events whose item exists, in one transaction; returns how many were stored and how many were skipped. */
  record(events: NewItemEvent[]): { accepted: number; unknown: number };
}

export function createClientEvents(db: Db): ClientEventStore {
  return {
    record(events) {
      const exists = db.prepare('SELECT 1 FROM items WHERE id = ?');
      const ev = createEvents(db);
      let accepted = 0;
      let unknown = 0;
      db.transaction(() => {
        for (const e of events) {
          if (!exists.get(e.itemId)) {
            unknown++;
            continue;
          }
          ev.record(e);
          accepted++;
        }
      })();
      return { accepted, unknown };
    },
  };
}

/**
 * Read-only dump for offline tooling: one JSON object per line, oldest first. There is deliberately no HTTP endpoint
 * or UI for this, and nothing prunes the table.
 */
export function exportEventsJsonl(db: Db, write: (line: string) => void, opts: { since?: string } = {}): number {
  const rows = db
    .prepare(
      `SELECT id, item_id, at, kind, from_value, to_value, source, meta FROM item_events
        WHERE at >= ? ORDER BY id`,
    )
    .iterate(opts.since ?? '') as IterableIterator<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
  let n = 0;
  for (const r of rows) {
    let meta: unknown = null;
    if (typeof r.meta === 'string') {
      try {
        meta = JSON.parse(r.meta);
      } catch {
        meta = r.meta;
      }
    }
    const out: ItemEventRow = {
      id: r.id,
      itemId: r.item_id,
      at: r.at,
      kind: r.kind,
      from: r.from_value,
      to: r.to_value,
      source: r.source,
      meta: meta as ItemEventRow['meta'],
    };
    write(JSON.stringify(out) + '\n');
    n++;
  }
  return n;
}
