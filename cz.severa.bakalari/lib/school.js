'use strict';

const { clean, toNumber, stripHtml } = require('./util');

function timeOf(str) {
  const t = Date.parse(str || '');
  return Number.isFinite(t) ? t : 0;
}

/** Normalizes /api/3/marks. Marks are returned newest first (by EditDate). */
function normalizeMarks(raw) {
  const subjects = [];
  const marks = [];
  for (const s of (raw && raw.Subjects) || []) {
    const name = clean(s.Subject && s.Subject.Name);
    const abbrev = clean(s.Subject && s.Subject.Abbrev);
    const averageText = clean(s.AverageText);
    subjects.push({
      name, abbrev, averageText, average: toNumber(averageText), pointsOnly: !!s.PointsOnly,
    });
    for (const m of s.Marks || []) {
      if (m.Id === undefined || m.Id === null) continue;
      marks.push({
        id: String(m.Id),
        subject: name,
        subjectAbbrev: abbrev,
        text: clean(m.MarkText),
        caption: clean(m.Caption),
        theme: clean(m.Theme),
        typeNote: clean(m.TypeNote),
        weight: typeof m.Weight === 'number' ? m.Weight : null,
        date: String(m.MarkDate || '').slice(0, 10),
        editTime: timeOf(m.EditDate) || timeOf(m.MarkDate),
        isPoints: !!m.IsPoints,
        maxPoints: Number(m.MaxPoints) || 0,
        averageText,
      });
    }
  }
  marks.sort((a, b) => b.editTime - a.editTime);

  // Plain average of subject averages, only for classic 1–5 grading.
  const graded = subjects.filter((s) => !s.pointsOnly && s.average !== null && s.average >= 1 && s.average <= 5);
  const overall = graded.length
    ? Math.round((graded.reduce((sum, s) => sum + s.average, 0) / graded.length) * 100) / 100
    : null;
  return { marks, subjects, overall };
}

function formatMark(mark) {
  if (mark.isPoints && mark.maxPoints) return `${mark.text}/${mark.maxPoints}`;
  return mark.text;
}

function normalizeMessages(list) {
  return (list || [])
    .filter((m) => m && m.Id !== undefined && m.Id !== null)
    .map((m) => ({
      id: String(m.Id),
      title: clean(m.Title),
      sender: clean(m.Sender && m.Sender.Name),
      text: stripHtml(m.Text, 1000),
      sentTime: timeOf(m.SentDate),
      read: !!m.Read,
      type: clean(m.$type || m.Type || m.Kind),
    }))
    .sort((a, b) => b.sentTime - a.sentTime);
}

function normalizeHomeworks(list) {
  return (list || [])
    .map((h) => ({
      id: clean(h.ID !== undefined ? h.ID : h.Id),
      subject: clean(h.Subject && h.Subject.Name),
      content: stripHtml(h.Content, 1000),
      due: String(h.DateEnd || '').slice(0, 10),
      assigned: String(h.DateAward || h.DateStart || '').slice(0, 10),
      done: !!h.Done,
      closed: !!h.Closed,
    }))
    .filter((h) => h.id);
}

module.exports = {
  normalizeMarks,
  formatMark,
  normalizeMessages,
  normalizeHomeworks,
};
