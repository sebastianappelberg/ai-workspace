// Five-field cron schedules (minute hour day-of-month month day-of-week) in an
// IANA time zone, for automations. Supports *, lists, ranges and steps;
// day-of-month and day-of-week match either when both are restricted, as in
// classic cron.
const ranges = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;

export interface Cron {
  fields: Set<number>[];
  /** Day-of-month and day-of-week were both restricted. */
  either: boolean;
  any: boolean[];
}

/** Parses a cron expression, or throws with the reason. */
export function parseCron(expression: string): Cron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5)
    throw new Error(
      "A schedule has five fields: minute hour day month weekday",
    );
  const fields = parts.map((part, i) => {
    const [lo, hi] = ranges[i];
    const values = new Set<number>();
    for (const item of part.split(",")) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(item);
      if (!m) throw new Error(`Unreadable schedule field: ${part}`);
      const step = m[2] ? Number(m[2]) : 1;
      let [from, to] =
        m[1] === "*"
          ? [lo, hi]
          : m[1].split("-").map(Number).length === 2
            ? (m[1].split("-").map(Number) as [number, number])
            : [Number(m[1]), m[2] ? hi : Number(m[1])];
      if (from < lo || to > hi || from > to || step < 1)
        throw new Error(`Schedule field out of range: ${part}`);
      for (let v = from; v <= to; v += step)
        values.add(i === 4 && v === 7 ? 0 : v);
    }
    return values;
  });
  const any = parts.map((p) => p === "*");
  return { fields, either: !any[2] && !any[4], any };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
/** A time's minute, hour, day, month and weekday in a time zone. */
function local(at: Date, tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      minute: "numeric",
      hour: "numeric",
      day: "numeric",
      month: "numeric",
      weekday: "short",
    });
    formatters.set(tz, f);
  }
  const parts = Object.fromEntries(
    f.formatToParts(at).map((p) => [p.type, p.value]),
  );
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return [
    Number(parts.minute),
    Number(parts.hour),
    Number(parts.day),
    Number(parts.month),
    weekdays.indexOf(parts.weekday),
  ];
}

/** Whether a time zone name is one this runtime knows. */
export function validTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function cronMatches(cron: Cron, at: Date, tz: string) {
  const [minute, hour, day, month, weekday] = local(at, tz);
  if (!cron.fields[0].has(minute) || !cron.fields[1].has(hour)) return false;
  if (!cron.fields[3].has(month)) return false;
  const dom = cron.fields[2].has(day),
    dow = cron.fields[4].has(weekday);
  return cron.either ? dom || dow : dom && dow;
}

const minute = 60_000;
/** How far back missed slots are looked for; older ones are gone. */
export const catchUpMs = 7 * 24 * 60 * minute;

/**
 * The latest slot after `after` and no later than `now`, if any: missed
 * slots coalesce into the latest one. Slots are whole minutes, as ISO times.
 */
export function dueSlot(
  expression: string,
  tz: string,
  after: string | undefined,
  now: Date,
): string | undefined {
  const cron = parseCron(expression);
  const end = Math.floor(now.getTime() / minute) * minute;
  const start = Math.max(
    after ? Math.floor(Date.parse(after) / minute) * minute + minute : end,
    end - catchUpMs,
  );
  for (let t = end; t >= start; t -= minute)
    if (cronMatches(cron, new Date(t), tz)) return new Date(t).toISOString();
  return undefined;
}

/** The next slot after `now`, for showing what is upcoming (looks a year ahead). */
export function nextSlot(expression: string, tz: string, now: Date) {
  const cron = parseCron(expression);
  const begin = Math.floor(now.getTime() / minute) * minute + minute;
  const limit = begin + 366 * 24 * 60 * minute;
  for (let t = begin; t < limit;) {
    const [m, hour, day, month, weekday] = local(new Date(t), tz);
    const dayMatches = cron.either
      ? cron.fields[2].has(day) || cron.fields[4].has(weekday)
      : cron.fields[2].has(day) && cron.fields[4].has(weekday);
    // Skip whole days and hours that can't match (approximate across a
    // daylight saving change, which only moves the skip by an hour).
    if (!cron.fields[3].has(month) || !dayMatches)
      t += ((23 - hour) * 60 + (60 - m)) * minute;
    else if (!cron.fields[1].has(hour)) t += (60 - m) * minute;
    else if (!cron.fields[0].has(m)) t += minute;
    else return new Date(t).toISOString();
  }
  return undefined;
}
