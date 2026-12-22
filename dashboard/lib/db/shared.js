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
// their day rather than the server's. Overtime is activity outside [workStart,
// workEnd], minutes from local midnight.
//
// Idle is reconstructed from the pairs the agent already sends: idle_start
// carries how long the user had already been idle, so the interval opens at
// timestamp - idleMs rather than at the event itself.
function buildAttendance(apps, events, { tzOffsetMinutes = 0, workStart = 540, workEnd = 1020 } = {}) {
  const offset = (Number(tzOffsetMinutes) || 0) * 60000;
  const dayOf = (ms) => new Date(ms + offset).toISOString().slice(0, 10);
  const buckets = new Map();
  const bucket = (day, machine) => {
    const key = `${day}|${machine || 'all'}`;
    let b = buckets.get(key);
    if (!b) {
      b = { date: day, machine_name: machine || '', active_seconds: 0, idle_seconds: 0,
        first_activity: null, last_activity: null, sessions: 0, overtime_seconds: 0 };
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

  const ws = Number(workStart);
  const we = Number(workEnd);
  for (const row of buckets.values()) {
    if (isFinite(ws) && isFinite(we) && row.first_activity && row.last_activity) {
      const dayStart = new Date(`${row.date}T00:00:00.000Z`).getTime() - offset;
      const first = new Date(row.first_activity).getTime();
      const last = new Date(row.last_activity).getTime();
      const openStart = dayStart + ws * 60000;
      const openEnd = dayStart + we * 60000;
      const early = first < openStart ? Math.min(last, openStart) - first : 0;
      const late = last > openEnd ? last - Math.max(first, openEnd) : 0;
      row.overtime_seconds = Math.max(0, Math.round(early / 1000)) + Math.max(0, Math.round(late / 1000));
    }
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
  buildAttendance,
  sanitizeEvent
};
