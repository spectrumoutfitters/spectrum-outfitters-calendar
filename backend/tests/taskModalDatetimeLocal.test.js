import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toDatetimeLocalValue, datetimeLocalToIso } from '../../frontend/src/utils/helpers.js';

const STARTED_UTC = '2026-12-24T14:00:00.000Z'; // 8:00 AM in America/Chicago (CST)
const COMPLETED_UTC = '2026-12-24T22:30:00.000Z'; // 4:30 PM in America/Chicago (CST)

function oldLoad(iso) {
  return new Date(iso).toISOString().slice(0, 16);
}

describe('task modal datetime-local round trip', () => {
  it('loads stored UTC timestamps as local wall time, not a UTC slice', () => {
    const loaded = toDatetimeLocalValue(STARTED_UTC);
    assert.match(loaded, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.equal(loaded.includes('Z'), false);

    const asLocal = new Date(STARTED_UTC);
    const pad = (n) => String(n).padStart(2, '0');
    const expected = `${asLocal.getFullYear()}-${pad(asLocal.getMonth() + 1)}-${pad(asLocal.getDate())}T${pad(asLocal.getHours())}:${pad(asLocal.getMinutes())}`;
    assert.equal(loaded, expected);
  });

  it('saving an unchanged start and finish keeps the original UTC timestamps', () => {
    const startedField = toDatetimeLocalValue(STARTED_UTC);
    const completedField = toDatetimeLocalValue(COMPLETED_UTC);

    assert.equal(datetimeLocalToIso(startedField), STARTED_UTC);
    assert.equal(datetimeLocalToIso(completedField), COMPLETED_UTC);
  });

  it('a second unchanged save does not drift the timestamps again', () => {
    const first = datetimeLocalToIso(toDatetimeLocalValue(STARTED_UTC));
    const second = datetimeLocalToIso(toDatetimeLocalValue(first));
    assert.equal(first, STARTED_UTC);
    assert.equal(second, STARTED_UTC);
  });

  it('the previous UTC-slice load shifted Houston wall time on save', () => {
    const previousField = oldLoad(STARTED_UTC);
    const shifted = datetimeLocalToIso(previousField);
    if (new Date(STARTED_UTC).getTimezoneOffset() === 0) {
      assert.equal(shifted, STARTED_UTC);
    } else {
      assert.notEqual(shifted, STARTED_UTC);
    }
  });

  it('empty values stay empty', () => {
    assert.equal(toDatetimeLocalValue(''), '');
    assert.equal(toDatetimeLocalValue(null), '');
    assert.equal(datetimeLocalToIso(''), null);
    assert.equal(datetimeLocalToIso(null), null);
  });
});
