import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { businessWeekEndingFriday } from '../../frontend/src/utils/helpers.js';

describe('businessWeekEndingFriday', () => {
  it('keeps a Friday calendar date on that Friday in a US timezone', () => {
    assert.equal(businessWeekEndingFriday('2026-12-11'), '2026-12-11');
    assert.equal(businessWeekEndingFriday('2026-06-12'), '2026-06-12');
  });

  it('moves Monday through Thursday forward to that week’s Friday', () => {
    assert.equal(businessWeekEndingFriday('2026-12-07'), '2026-12-11');
    assert.equal(businessWeekEndingFriday('2026-12-10'), '2026-12-11');
    assert.equal(businessWeekEndingFriday('2026-03-30'), '2026-04-03');
  });

  it('moves Saturday back to the Friday that just ended', () => {
    assert.equal(businessWeekEndingFriday('2026-12-12'), '2026-12-11');
    assert.equal(businessWeekEndingFriday('2026-01-03'), '2026-01-02');
    assert.equal(businessWeekEndingFriday('2026-03-07'), '2026-03-06');
  });

  it('moves Sunday forward to the coming Friday', () => {
    assert.equal(businessWeekEndingFriday('2026-12-13'), '2026-12-18');
    assert.equal(businessWeekEndingFriday('2026-03-01'), '2026-03-06');
  });

  it('reads a Date as the Houston calendar day, including Friday evening', () => {
    // Friday 2026-12-11 8:00pm CST is Saturday 02:00 UTC.
    assert.equal(businessWeekEndingFriday(new Date('2026-12-12T02:00:00.000Z')), '2026-12-11');
    // Friday 2026-06-12 7:30pm CDT is Saturday 00:30 UTC.
    assert.equal(businessWeekEndingFriday(new Date('2026-06-13T00:30:00.000Z')), '2026-06-12');
    // Saturday 2026-12-12 10:00am CST.
    assert.equal(businessWeekEndingFriday(new Date('2026-12-12T16:00:00.000Z')), '2026-12-11');
  });

  it('rejects values that are not a real calendar date', () => {
    assert.equal(businessWeekEndingFriday(''), null);
    assert.equal(businessWeekEndingFriday('2026-02-31'), null);
    assert.equal(businessWeekEndingFriday('not-a-date'), null);
  });
});
