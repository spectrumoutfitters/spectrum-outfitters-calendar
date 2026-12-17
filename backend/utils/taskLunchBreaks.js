/**
 * A lunch punch is the clock-out whose notes contain "Lunch break".
 * The lunch ends at the next non-lunch clock-in, not at every later clock-in.
 * Joining all later punches makes one lunch look like several overlapping spans,
 * and task working time subtracts each of them.
 */

export const TASK_LUNCH_BREAKS_SQL = `
  SELECT
    te.clock_out AS break_start,
    (
      SELECT te2.clock_in
      FROM time_entries te2
      WHERE te2.user_id = te.user_id
        AND te2.clock_in > te.clock_out
        AND (te2.notes IS NULL OR te2.notes NOT LIKE '%Lunch break%')
      ORDER BY te2.clock_in ASC
      LIMIT 1
    ) AS break_end,
    'Lunch break' AS reason,
    te.notes
  FROM time_entries te
  WHERE te.user_id = ?
    AND te.notes LIKE '%Lunch break%'
    AND te.clock_out IS NOT NULL
    AND te.clock_out >= ?
    AND te.clock_out <= ?
  ORDER BY te.clock_out ASC
`;

export function taskLunchWindowEnd(completedAt) {
  return completedAt || '9999-12-31 23:59:59';
}

export function mapTaskLunchBreakRows(rows, userName) {
  const mapped = [];
  for (const row of rows || []) {
    if (!row?.break_start) continue;
    mapped.push({
      break_start: row.break_start,
      break_end: row.break_end || null,
      reason: row.reason || 'Lunch break',
      notes: row.notes,
      user_name: userName || 'Unknown',
    });
  }
  return mapped;
}

export async function fetchTaskLunchBreaks(db, { userId, startedAt, completedAt, userName }) {
  const rows = await db.allAsync(TASK_LUNCH_BREAKS_SQL, [
    userId,
    startedAt,
    taskLunchWindowEnd(completedAt),
  ]);
  return mapTaskLunchBreakRows(rows, userName);
}
