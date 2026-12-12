import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const originalError = console.error;

/**
 * Load updateInstanceStatuses without importing compliance.js.
 * That module opens SQLite on import. The parameter list is `(io)`,
 * so the body brace is the `{` at the end of the signature.
 * getTodayInCentral stays outside the slice; each test supplies a fixed day.
 */
function loadUpdateInstanceStatuses(today) {
  const src = fs.readFileSync(path.join(here, '../routes/compliance.js'), 'utf8');
  const signature = 'async function updateInstanceStatuses(io) {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, start + signature.length - 1));

  if (!body.includes("newStatus = 'due_soon'") || !body.includes('notified_overdue')) {
    throw new Error('slice missed the compliance status transition');
  }
  if (
    body.includes('function calculateDueDate') ||
    body.includes('function ensureInstances') ||
    body.includes('function getTodayInCentral') ||
    body.includes('router.get') ||
    body.includes('calculateWeeklyPayroll') ||
    body.includes('getMissingDays')
  ) {
    throw new Error('slice pulled in neighboring compliance helpers');
  }

  return new Function(
    'db',
    'function getTodayInCentral() { return ' + JSON.stringify(today) + '; }\n' +
      body +
      '\nreturn updateInstanceStatuses;\n'
  );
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

function createIo() {
  const events = [];
  return {
    events,
    io: {
      to(room) {
        return {
          emit(event, payload) {
            events.push({ room, event, payload });
          },
        };
      },
    },
  };
}

function createDb(instances, { failInsertIds = new Set() } = {}) {
  const calls = [];
  const db = {
    async allAsync(sql, params) {
      calls.push({ op: 'all', sql, params });
      return instances;
    },
    async runAsync(sql, params) {
      calls.push({ op: 'run', sql, params });
      if (/INSERT\s+INTO\s+messages/i.test(sql)) {
        const blob = `${sql}\n${(params || []).map(String).join('\n')}`;
        if ([...failInsertIds].some((hint) => blob.includes(hint))) {
          throw new Error('admin board unavailable');
        }
      }
      return { changes: 1 };
    },
  };
  return { calls, db };
}

function compact(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function excludesPaidAndFiled(sql) {
  const text = compact(sql).toLowerCase();
  const notIn = text.match(/status\s+not\s+in\s*\(([^)]*)\)/);
  if (notIn) {
    return /['"]paid['"]/.test(notIn[1]) && /['"]filed['"]/.test(notIn[1]);
  }
  const paid = /status\s*(?:!=|<>)\s*['"]paid['"]/.test(text);
  const filed = /status\s*(?:!=|<>)\s*['"]filed['"]/.test(text);
  return paid && filed;
}

function assertOpenQuery(calls) {
  assert.ok(
    calls.some((call) => call.op === 'all' && excludesPaidAndFiled(call.sql)),
    'open instances must leave out paid and filed rows'
  );
}

function assignments(sql, params) {
  const text = compact(sql);
  const bindings = {};
  const re = /([a-z_]+)\s*=\s*(\?|CURRENT_TIMESTAMP|\d+|'[^']*')/gi;
  let paramIndex = 0;
  let match;
  while ((match = re.exec(text))) {
    const column = match[1].toLowerCase();
    const raw = match[2];
    if (raw === '?') {
      bindings[column] = params[paramIndex];
      paramIndex += 1;
    } else if (/^CURRENT_TIMESTAMP$/i.test(raw)) {
      bindings[column] = 'CURRENT_TIMESTAMP';
    } else if (/^\d+$/.test(raw)) {
      bindings[column] = Number(raw);
    } else {
      bindings[column] = raw.slice(1, -1);
    }
  }
  assert.equal(paramIndex, params?.length ?? 0, 'every bound value must belong to a named column');
  return bindings;
}

function statusWrites(calls) {
  return calls.filter((call) => call.op === 'run' && /UPDATE\s+compliance_instances\s+SET\s+status\s*=/i.test(compact(call.sql)));
}

function flagWrites(calls) {
  return calls.filter((call) => call.op === 'run' && /UPDATE\s+compliance_instances\s+SET\s+notified_/i.test(compact(call.sql)));
}

function messageWrites(calls) {
  return calls.filter((call) => call.op === 'run' && /INSERT\s+INTO\s+messages/i.test(compact(call.sql)));
}

function messageRow(sql, params) {
  const text = compact(sql);
  const matched = text.match(/INSERT\s+INTO\s+messages\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i);
  assert.ok(matched, 'compliance alerts insert one messages row');
  const columns = matched[1].split(',').map((part) => part.trim().toLowerCase());
  const values = matched[2].split(',').map((part) => part.trim());
  assert.equal(columns.length, values.length, 'message columns and values must stay aligned');
  const bindings = {};
  let paramIndex = 0;
  for (let i = 0; i < columns.length; i += 1) {
    if (values[i] === '?') {
      bindings[columns[i]] = params[paramIndex];
      paramIndex += 1;
    } else if (/^\d+$/.test(values[i])) {
      bindings[columns[i]] = Number(values[i]);
    } else if (/^'[^']*'$/.test(values[i])) {
      bindings[columns[i]] = values[i].slice(1, -1);
    } else {
      bindings[columns[i]] = values[i];
    }
  }
  assert.equal(paramIndex, params.length, 'every bound message value must belong to a named column');
  return { ...bindings, message: String(bindings.message ?? '') };
}

function assertAlert(call, { name, period, dueDate, overdue }) {
  const row = messageRow(call.sql, call.params);
  assert.equal(row.is_team_message, 1);
  assert.equal(row.board_type, 'admin_board');
  assert.match(row.message, new RegExp(name));
  assert.match(row.message, new RegExp(period));
  if (overdue) {
    assert.match(row.message, /overdue/i);
  } else {
    assert.doesNotMatch(row.message, /overdue/i);
    assert.match(row.message, new RegExp(dueDate));
  }
  return row;
}

function assertStatus(call, { status, id }) {
  const bindings = assignments(call.sql, call.params);
  assert.equal(bindings.status, status);
  assert.equal(bindings.id, id);
}

function assertFlag(call, { flag, id }) {
  const bindings = assignments(call.sql, call.params);
  assert.equal(bindings[flag], 1);
  const other = flag === 'notified_overdue' ? 'notified_due_soon' : 'notified_overdue';
  assert.equal(bindings[other], undefined);
  assert.equal(bindings.id, id);
}

function assertEmit(events, { urgency, id, message }) {
  const match = events.find((event) => event.payload?.instance_id === id);
  assert.ok(match, `expected an admin alert for instance ${id}`);
  assert.equal(match.room, 'admin');
  assert.equal(match.event, 'admin_notification');
  assert.equal(match.payload.type, 'compliance_alert');
  assert.equal(match.payload.urgency, urgency);
  assert.equal(match.payload.message, message);
}

const logged = [];

afterEach(() => {
  console.error = originalError;
  logged.length = 0;
});

function captureErrors() {
  console.error = (...args) => {
    logged.push(args);
  };
}

function instance(overrides) {
  return {
    id: 42,
    status: 'pending',
    due_date: '2026-04-15',
    reminder_days_before: 7,
    notified_due_soon: 0,
    notified_overdue: 0,
    obligation_name: 'Texas sales tax',
    period_label: 'Q1 2026',
    ...overrides,
  };
}

async function runStatuses(today, instances, { io = createIo(), failInsertIds = new Set() } = {}) {
  const store = createDb(instances, { failInsertIds });
  const update = loadUpdateInstanceStatuses(today)(store.db);
  await update(io ? io.io : null);
  return { calls: store.calls, events: io ? io.events : [] };
}

describe('updateInstanceStatuses', () => {
  it('marks an obligation due today as due_soon and alerts the admin board', async () => {
    const row = instance({ id: 42, due_date: '2026-04-15', status: 'pending' });
    const { calls, events } = await runStatuses('2026-04-15', [row]);

    assertOpenQuery(calls);
    assert.equal(statusWrites(calls).length, 1);
    assertStatus(statusWrites(calls)[0], { status: 'due_soon', id: 42 });
    assert.equal(messageWrites(calls).length, 1);
    const alert = assertAlert(messageWrites(calls)[0], {
      name: 'Texas sales tax',
      period: 'Q1 2026',
      dueDate: '2026-04-15',
      overdue: false,
    });
    assertFlag(flagWrites(calls)[0], { flag: 'notified_due_soon', id: 42 });
    assert.equal(flagWrites(calls).length, 1);
    assertEmit(events, { urgency: 'due_soon', id: 42, message: alert.message });
  });

  it('marks the next day overdue even after the due_soon alert was already sent', async () => {
    const row = instance({
      id: 7,
      status: 'due_soon',
      due_date: '2026-04-15',
      notified_due_soon: 1,
      notified_overdue: 0,
    });
    const { calls, events } = await runStatuses('2026-04-16', [row]);

    assertOpenQuery(calls);
    assertStatus(statusWrites(calls)[0], { status: 'overdue', id: 7 });
    const alert = assertAlert(messageWrites(calls)[0], {
      name: 'Texas sales tax',
      period: 'Q1 2026',
      overdue: true,
    });
    assertFlag(flagWrites(calls)[0], { flag: 'notified_overdue', id: 7 });
    assertEmit(events, { urgency: 'overdue', id: 7, message: alert.message });
  });

  it('keeps the last day of a custom reminder window as due_soon and the next day pending', async () => {
    const inside = instance({
      id: 11,
      obligation_name: 'Quarterly estimate',
      period_label: 'Q2 2026',
      due_date: '2026-06-04',
      reminder_days_before: 3,
      status: 'pending',
    });
    const outside = instance({
      id: 12,
      obligation_name: 'Annual franchise',
      period_label: '2026',
      due_date: '2026-06-05',
      reminder_days_before: 3,
      status: 'pending',
    });
    const { calls, events } = await runStatuses('2026-06-01', [inside, outside]);

    assertOpenQuery(calls);
    assert.equal(statusWrites(calls).length, 1);
    assertStatus(statusWrites(calls)[0], { status: 'due_soon', id: 11 });
    assert.equal(messageWrites(calls).length, 1);
    assertAlert(messageWrites(calls)[0], {
      name: 'Quarterly estimate',
      period: 'Q2 2026',
      dueDate: '2026-06-04',
      overdue: false,
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.instance_id, 11);
    assert.ok(!events.some((event) => event.payload?.instance_id === 12));
  });

  it('uses a 7-day reminder when the obligation does not set one', async () => {
    const onWindow = instance({
      id: 21,
      due_date: '2026-06-08',
      reminder_days_before: null,
      obligation_name: 'Payroll deposit',
      period_label: 'May 2026',
    });
    const pastWindow = instance({
      id: 22,
      due_date: '2026-06-09',
      reminder_days_before: null,
      obligation_name: 'Liquor license',
      period_label: '2026',
      status: 'pending',
    });
    const { calls, events } = await runStatuses('2026-06-01', [onWindow, pastWindow]);

    assertOpenQuery(calls);
    assert.equal(statusWrites(calls).length, 1);
    assertStatus(statusWrites(calls)[0], { status: 'due_soon', id: 21 });
    assertAlert(messageWrites(calls)[0], {
      name: 'Payroll deposit',
      period: 'May 2026',
      dueDate: '2026-06-08',
      overdue: false,
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.instance_id, 21);
  });

  it('does not write or alert when the stored status is already right', async () => {
    const row = instance({
      id: 5,
      status: 'overdue',
      due_date: '2026-04-14',
      notified_overdue: 1,
    });
    const { calls, events } = await runStatuses('2026-04-15', [row]);

    assertOpenQuery(calls);
    assert.equal(calls.filter((call) => call.op === 'run').length, 0);
    assert.equal(events.length, 0);
  });

  it('saves a newly overdue status without posting a second alert', async () => {
    const row = instance({
      id: 9,
      status: 'pending',
      due_date: '2026-04-14',
      notified_overdue: 1,
    });
    const { calls, events } = await runStatuses('2026-04-15', [row]);

    assertOpenQuery(calls);
    assert.equal(statusWrites(calls).length, 1);
    assertStatus(statusWrites(calls)[0], { status: 'overdue', id: 9 });
    assert.equal(messageWrites(calls).length, 0);
    assert.equal(flagWrites(calls).length, 0);
    assert.equal(events.length, 0);
  });

  it('keeps going when one admin-board insert fails', async () => {
    captureErrors();
    const first = instance({
      id: 31,
      due_date: '2026-04-14',
      obligation_name: 'Texas sales tax',
      period_label: 'Q1 2026',
    });
    const second = instance({
      id: 32,
      due_date: '2026-04-15',
      obligation_name: 'Quarterly estimate',
      period_label: 'Q2 2026',
    });
    const io = createIo();
    const store = createDb([first, second], {
      failInsertIds: new Set(['Texas sales tax']),
    });
    const update = loadUpdateInstanceStatuses('2026-04-15')(store.db);

    await assert.doesNotReject(() => update(io.io));

    assertOpenQuery(store.calls);
    const statuses = statusWrites(store.calls);
    assert.equal(statuses.length, 2);
    assertStatus(statuses[0], { status: 'overdue', id: 31 });
    assertStatus(statuses[1], { status: 'due_soon', id: 32 });
    assert.equal(messageWrites(store.calls).length, 2);
    assert.equal(flagWrites(store.calls).length, 1);
    assertFlag(flagWrites(store.calls)[0], { flag: 'notified_due_soon', id: 32 });
    assert.equal(io.events.length, 1);
    assert.equal(io.events[0].payload.instance_id, 32);
    assert.ok(logged.some((args) => args.map(String).join(' ').includes('admin board unavailable')));
  });

  it('still saves the status when no socket server is attached', async () => {
    const row = instance({ id: 42, due_date: '2026-04-14', status: 'pending' });
    const { calls } = await runStatuses('2026-04-15', [row], { io: null });

    assertOpenQuery(calls);
    assertStatus(statusWrites(calls)[0], { status: 'overdue', id: 42 });
  });
});
