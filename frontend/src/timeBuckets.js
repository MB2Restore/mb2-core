// Time categories → pay buckets (DJ, Dec 7, 2026). Shared by the weekly timesheet, the export and the Time Off report.
//   worked  = jobs, Shop, Business Development, Job Not Listed
//   pto     = Paid Time Off (paid)
//   holiday = Holiday (paid)
//   unpaid  = Unpaid Time Off (not paid)
//   lunch   = Lunch (not paid, not counted in total hours)
// Total hours = everything except lunch.  Total paid hours = worked + PTO + holiday.
export const BUCKET_OF = {
  'category:pto': 'pto',
  'category:holiday': 'holiday',
  'category:unpaid': 'unpaid',
  'category:lunch': 'lunch',
};
export const bucketOf = (e) => BUCKET_OF[e && e.job_id] || 'worked';

export const BUCKET_LABEL = {
  worked: 'Worked', pto: 'Paid Time Off', holiday: 'Holiday', unpaid: 'Unpaid Time Off', lunch: 'Lunch',
};

// Minutes per bucket for a list of time entries.
export function sumBuckets(entries) {
  const m = { worked: 0, pto: 0, holiday: 0, unpaid: 0, lunch: 0 };
  (entries || []).forEach((e) => { m[bucketOf(e)] += e.duration_minutes || 0; });
  return {
    ...m,
    total: m.worked + m.pto + m.holiday + m.unpaid, // total hours (lunch excluded)
    paid: m.worked + m.pto + m.holiday,             // total paid hours
  };
}
