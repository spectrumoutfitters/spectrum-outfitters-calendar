import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calculateTaskTotalDuration,
  calculateTaskWorkingTime,
} from '../utils/taskTimeTracking.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load addTimeTrackingToTask without importing routes/tasks.js.
 * That module imports push notifications (side effects) and the AI client.
 * The signature's first `{` is the function body.
 */
function loadAddTimeTrackingToTask() {
  const src = fs.readFileSync(path.join(here, '../routes/tasks.js'), 'utf8');
  const signature = 'async function addTimeTrackingToTask(task, db) {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, start + signature.length - 1));

  if (!body.includes('task_breaks') || !body.includes('break_start')) {
    throw new Error('slice missed the task break query');
  }
  if (
    body.includes('router.get') ||
    body.includes('ensureTasksArchivedColumn') ||
    body.includes('sendPushToUser') ||
    body.includes('function formatDuration')
  ) {
    throw new Error('slice pulled in neighboring task routes');
  }

  return new Function(
    'calculateTaskWorkingTime',
    'calculateTaskTotalDuration',
    `${body}\nreturn addTimeTrackingToTask;\n`,
  )(calculateTaskWorkingTime, calculateTaskTotalDuration);
}

function endOfBrace(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (quote === '`' && ch === '$' && src[i + 1] === '{') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error('unterminated function');
}

function compact(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function createDb(rowsByTask, { fail = false } = {}) {
  const calls = [];
  return {
    calls,
    async allAsync(sql, params = []) {
      calls.push({ sql: compact(sql), params: [...params] });
      if (fail) throw new Error('task_breaks missing');
      if (!/task_breaks/i.test(sql)) return [];
      const taskId = params.find((value) => rowsByTask.has(value));
      const rows = (rowsByTask.get(taskId) || []).map((row) => ({ ...row }));
      if (/order by\s+(?:[\w.]+\.)?break_start\s+desc/i.test(compact(sql))) {
        rows.sort((a, b) => String(b.break_start).localeCompare(String(a.break_start)));
      }
      return rows;
    },
  };
}

const addTimeTrackingToTask = loadAddTimeTrackingToTask();

describe('addTimeTrackingToTask', () => {
  it('returns a missing task without querying breaks', async () => {
    const db = createDb(new Map());
    assert.equal(await addTimeTrackingToTask(null, db), null);
    assert.equal(await addTimeTrackingToTask(undefined, db), undefined);
    assert.equal(db.calls.length, 0);
  });

  it('keeps the newest open break active and the latest completed end as the restart', async () => {
    const rows = [
      { id: 1, break_start: '2026-04-01T10:00:00.000Z', break_end: null, user_name: 'Early' },
      { id: 2, break_start: '2026-04-01T12:00:00.000Z', break_end: null, user_name: 'Late' },
      {
        id: 3,
        break_start: '2026-04-01T11:00:00.000Z',
        break_end: '2026-04-01T11:30:00.000Z',
        user_name: 'Sam',
      },
    ];
    const db = createDb(new Map([[7, rows]]));
    const task = {
      id: 7,
      started_at: '2026-04-01T09:00:00.000Z',
      completed_at: '2026-04-01T16:00:00.000Z',
      status: 'completed',
    };

    const result = await addTimeTrackingToTask(task, db);

    assert.equal(result, task);
    assert.equal(db.calls.length, 1);
    assert.equal(db.calls[0].params[0], 7);
    assert.match(db.calls[0].sql, /task_breaks/i);
    assert.equal(result.active_break.id, 2);
    assert.equal(result.last_restarted_at, '2026-04-01T11:30:00.000Z');
    assert.equal(result.last_restarted_by, 'Sam');
    assert.equal(result.breaks.length, 3);
  });

  it('picks the restart from the latest break end, not the latest break start', async () => {
    const rows = [
      {
        id: 1,
        break_start: '2026-04-01T09:00:00.000Z',
        break_end: '2026-04-01T15:00:00.000Z',
        user_name: 'Long',
      },
      {
        id: 2,
        break_start: '2026-04-01T13:00:00.000Z',
        break_end: '2026-04-01T13:20:00.000Z',
        user_name: 'Short',
      },
    ];
    const db = createDb(new Map([[4, rows]]));
    const task = {
      id: 4,
      started_at: '2026-04-01T08:00:00.000Z',
      completed_at: '2026-04-01T17:00:00.000Z',
      status: 'completed',
    };

    const result = await addTimeTrackingToTask(task, db);

    assert.equal(result.active_break, null);
    assert.equal(result.last_restarted_at, '2026-04-01T15:00:00.000Z');
    assert.equal(result.last_restarted_by, 'Long');
    assert.deepEqual(result.timeTracking, calculateTaskWorkingTime(result));
    assert.deepEqual(result.totalDuration, calculateTaskTotalDuration(result));
  });

  it('still attaches empty break fields when the break query fails', async () => {
    const db = createDb(new Map(), { fail: true });
    const task = {
      id: 3,
      started_at: '2026-04-01T13:00:00.000Z',
      completed_at: '2026-04-01T15:00:00.000Z',
      status: 'completed',
    };

    const result = await addTimeTrackingToTask(task, db);

    assert.equal(result, task);
    assert.deepEqual(result.breaks, []);
    assert.equal(result.active_break, null);
    assert.equal(result.last_restarted_at, null);
    assert.equal(result.last_restarted_by, null);
    assert.deepEqual(result.timeTracking, calculateTaskWorkingTime(result));
    assert.deepEqual(result.totalDuration, calculateTaskTotalDuration(result));
  });

  it('queries breaks for task id 0', async () => {
    const rows = [
      {
        id: 9,
        break_start: '2026-04-02T10:00:00.000Z',
        break_end: '2026-04-02T10:15:00.000Z',
        user_name: 'Zero',
      },
    ];
    const db = createDb(new Map([[0, rows]]));
    const task = {
      id: 0,
      started_at: '2026-04-02T09:00:00.000Z',
      completed_at: '2026-04-02T12:00:00.000Z',
      status: 'completed',
    };

    const result = await addTimeTrackingToTask(task, db);

    assert.equal(db.calls[0].params[0], 0);
    assert.equal(result.active_break, null);
    assert.equal(result.last_restarted_at, '2026-04-02T10:15:00.000Z');
    assert.equal(result.last_restarted_by, 'Zero');
  });
});
