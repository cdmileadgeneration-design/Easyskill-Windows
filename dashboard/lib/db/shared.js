// Helpers shared by every datastore backend (sqlite + mongodb).

const ALLOWED_TABLES = new Set([
  'application_usage', 'website_visits', 'file_activities', 'system_events',
  'screenshots', 'usb_devices', 'processes', 'network_connections', 'installed_software'
]);

function isValidIdentifier(name) {
  return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "machine_name" or, for legacy rows, user_name stored as "HOSTNAME\user".
// Passing column === 'machine_name' restricts the match to an exact comparison.
// Hostnames are case-insensitive on Windows, so every machine match compares
// case-insensitively - otherwise a PC whose agent reports "desktop-abc" is
// listed in the dropdown but returns zero rows when selected.
function machineClauseSql(machineName, column = 'user_name') {
  if (!machineName) return { sql: '', params: [] };
  if (column === 'machine_name') return { sql: ' AND machine_name = ? COLLATE NOCASE', params: [machineName] };
  return { sql: ` AND (machine_name = ? COLLATE NOCASE OR ${column} LIKE ?)`, params: [machineName, `${machineName}\\%`] };
}

// MongoDB cannot use an index for a case-insensitive regex, so matching one
// machine used to scan every document in the collection. That is what made
// per-machine loads slow and eventually time out behind a proxy once the
// collections grew. The common spellings of a hostname are matched with $in
// instead, which the { machine_name, <time> } indexes serve directly.
// Rows written before machine_name existed only carry "HOST\\user" in
// user_name, so the regex survives behind `legacy` and is used only when the
// fast query returns nothing.
function machineVariants(machineName) {
  const name = String(machineName);
  return [...new Set([name, name.toUpperCase(), name.toLowerCase()])];
}

function machineMatchMongo(machineName, column = 'user_name', { legacy = false } = {}) {
  if (!machineName) return null;
  const any = { $in: machineVariants(machineName) };
  if (column === 'machine_name' || !legacy) return { machine_name: any };
  return {
    $or: [
      { machine_name: any },
      { [column]: { $regex: `^${escapeRegex(machineName)}\\\\`, $options: 'i' } },
      { hostname: any }
    ]
  };
}

// Neutral date-range representation translated by each backend.
function dateClauseSql(field, startDate, endDate) {
  let sql = '';
  const params = [];
  if (startDate) { sql += ` AND ${field} >= ?`; params.push(startDate); }
  if (endDate) { sql += ` AND ${field} <= ?`; params.push(endDate); }
  return { sql, params };
}

function dateMatchMongo(field, startDate, endDate) {
  const match = {};
  if (startDate || endDate) {
    match[field] = {
      ...(startDate ? { $gte: startDate } : {}),
      ...(endDate ? { $lte: endDate } : {})
    };
  }
  return match;
}

// Summary cards are scoped to a single calendar day.
function dayRange(dateStr) {
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || '');
  const day = valid ? dateStr : new Date().toISOString().slice(0, 10);
  const end = new Date(new Date(`${day}T00:00:00.000Z`).getTime() + 86400000).toISOString().slice(0, 10);
  return [day, end];
}

// Turns raw application rows + idle_start/idle_end events into per-local-day
// attendance rows. tzOffsetMinutes is the viewer's UTC offset, so a "day" means
// their day rather than the server's.
//
// Idle is reconstructed from the pairs the agent already sends: idle_start
// carries how long the user had already been idle, so the interval opens at
// timestamp - idleMs rather than at the event itself.
//
// workHours is the saved schedule { default: {...}, machines: { name: {...} } }
// where each entry is { start: "09:00", end: "17:00", grace: 15 }. A machine
// with no entry falls back to the default, then to DEFAULT_WORK_HOURS, so the
// report always produces overtime numbers even before anything is configured.
// grace is minutes of leeway: arriving/leaving inside it is not overtime.
const DEFAULT_WORK_HOURS = { start: 540, end: 1020, grace: 0 };   // 09:00 - 17:00

function hhmmToMinutes(value) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function minutesToHhmm(minutes) {
  const n = Number(minutes);
  if (!isFinite(n)) return null;
  const m = ((Math.round(n) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// One machine's schedule in minutes, or null when it is unusable (bad HH:MM,
// or an end at/before the start - an overnight shift would break day bucketing).
function normalizeWorkHours(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const start = hhmmToMinutes(raw.start);
  const end = hhmmToMinutes(raw.end);
  if (start == null || end == null || end <= start) return null;
  const graceRaw = Number(raw.grace);
  return { start, end, grace: isFinite(graceRaw) ? Math.min(Math.max(Math.round(graceRaw), 0), 600) : 0 };
}

function buildAttendance(apps, events, { tzOffsetMinutes = 0, workHours = null } = {}) {
  const offset = (Number(tzOffsetMinutes) || 0) * 60000;
  const dayOf = (ms) => new Date(ms + offset).toISOString().slice(0, 10);
  const buckets = new Map();

  const byMachine = (workHours && typeof workHours.machines === 'object' && workHours.machines) || {};
  const fallback = normalizeWorkHours(workHours && workHours.default);
  const scheduleFor = (machine) =>
    (machine && normalizeWorkHours(byMachine[machine])) || fallback || DEFAULT_WORK_HOURS;

  const bucket = (day, machine) => {
    const key = `${day}|${machine || 'all'}`;
    let b = buckets.get(key);
    if (!b) {
      b = { date: day, machine_name: machine || '', active_seconds: 0, idle_seconds: 0,
        first_activity: null, last_activity: null, sessions: 0,
        work_start: null, work_end: null, overtime_seconds: 0,
        late_start_seconds: 0, early_leave_seconds: 0 };
      buckets.set(key, b);
    }
    return b;
  };

  for (const a of apps || []) {
    const startMs = new Date(a.start_time).getTime();
    if (!isFinite(startMs)) continue;
    const dur = Number(a.duration) || 0;
    const parsedEnd = new Date(a.end_time).getTime();
    const endMs = isFinite(parsedEnd) ? parsedEnd : startMs + dur * 1000;
    const b = bucket(dayOf(startMs), a.machine_name);
    b.active_seconds += dur;
    b.sessions += 1;
    if (!b.first_activity || a.start_time < b.first_activity) b.first_activity = a.start_time;
    const endIso = new Date(endMs).toISOString();
    if (!b.last_activity || endIso > b.last_activity) b.last_activity = endIso;
  }

  const open = new Map();
  for (const e of events || []) {
    const ts = new Date(e.timestamp).getTime();
    if (!isFinite(ts)) continue;
    const machine = e.machine_name || '';
    if (e.event_type === 'idle_start') {
      let startedAt = ts;
      try {
        const idleMs = Number(JSON.parse(e.event_data || '{}').idleMs);
        if (isFinite(idleMs) && idleMs > 0) startedAt = ts - idleMs;
      } catch (err) { /* event_data may be absent */ }
      const prev = open.get(machine);
      if (!prev || startedAt < prev) open.set(machine, startedAt);
    } else {
      const startedAt = open.get(machine);
      open.delete(machine);
      if (startedAt == null || ts <= startedAt) continue;
      bucket(dayOf(startedAt), machine).idle_seconds += Math.round((ts - startedAt) / 1000);
    }
  }
  // An idle_start with no matching idle_end yet: count to the end of the range.
  const rangeEndMs = Date.now();
  for (const [machine, startedAt] of open) {
    if (rangeEndMs > startedAt) {
      bucket(dayOf(startedAt), machine).idle_seconds += Math.round((rangeEndMs - startedAt) / 1000);
    }
  }

  for (const row of buckets.values()) {
    const sched = scheduleFor(row.machine_name);
    row.work_start = minutesToHhmm(sched.start);
    row.work_end = minutesToHhmm(sched.end);
    if (!row.first_activity || !row.last_activity) continue;

    const dayStart = new Date(`${row.date}T00:00:00.000Z`).getTime() - offset;
    const first = new Date(row.first_activity).getTime();
    const last = new Date(row.last_activity).getTime();
    // Grace widens the window on both sides before anything counts as overtime.
    const openStart = dayStart + (sched.start - sched.grace) * 60000;
    const openEnd = dayStart + (sched.end + sched.grace) * 60000;
    const hardStart = dayStart + sched.start * 60000;
    const hardEnd = dayStart + sched.end * 60000;

    const beforeStart = first < openStart ? Math.min(last, openStart) - first : 0;
    const afterEnd = last > openEnd ? last - Math.max(first, openEnd) : 0;
    row.overtime_seconds = Math.max(0, Math.round(beforeStart / 1000)) + Math.max(0, Math.round(afterEnd / 1000));

    // How late they turned up / how early they stopped, beyond the grace period.
    row.late_start_seconds = first > hardStart + sched.grace * 60000
      ? Math.round((first - (hardStart + sched.grace * 60000)) / 1000) : 0;
    row.early_leave_seconds = last < hardEnd - sched.grace * 60000
      ? Math.round(((hardEnd - sched.grace * 60000) - last) / 1000) : 0;
  }

  const rows = [...buckets.values()];
  rows.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.machine_name).localeCompare(String(b.machine_name)));
  return rows;
}

// Validates + normalises one agent event before insert.
// columnsOf(table) returns the writable column list, or null to accept every
// identifier-shaped field (document stores).
function sanitizeEvent(rawEvent, { machineName, table, columnsOf }) {
  const evt = { ...rawEvent };
  delete evt._table;
  delete evt.id;
  delete evt._id;

  const columns = columnsOf(table);
  if (machineName) {
    if (evt.user_name) evt.user_name = `${machineName}\\${evt.user_name}`;
    if (!columns || columns.includes('machine_name')) evt.machine_name = machineName;
  }

  const doc = {};
  for (const key of Object.keys(evt)) {
    if (!isValidIdentifier(key)) continue;
    if (columns && !columns.includes(key)) continue;
    doc[key] = evt[key];
  }
  return doc;
}

module.exports = {
  ALLOWED_TABLES,
  isValidIdentifier,
  escapeRegex,
  machineClauseSql,
  machineMatchMongo,
  machineVariants,
  dateClauseSql,
  dateMatchMongo,
  dayRange,
  DEFAULT_WORK_HOURS,
  hhmmToMinutes,
  minutesToHhmm,
  normalizeWorkHours,
  buildAttendance,
  sanitizeEvent
};
