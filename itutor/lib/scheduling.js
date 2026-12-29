import { text, choice, validTimezone } from './security.js';

const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function validateAvailability(body) {
  const timezone = validTimezone(body.timezone);
  if (!Array.isArray(body.windows) || body.windows.length > 28 || !Array.isArray(body.exceptions) || body.exceptions.length > 60) {
    throw Object.assign(new Error('Supply weekly windows and up to 60 date exceptions.'), { status: 400 });
  }
  const window = value => {
    const start = text(value.start, 'Start time', 5);
    const end = text(value.end, 'End time', 5);
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(start) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(end) || end <= start) {
      throw Object.assign(new Error('Availability requires a valid start before end on the same day.'), { status: 400 });
    }
    return { start, end };
  };
  return {
    timezone,
    windows: body.windows.map(value => ({ day: choice(value.day, [0, 1, 2, 3, 4, 5, 6], 'day'), ...window(value) })),
    exceptions: body.exceptions.map(value => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value.date) || !Array.isArray(value.windows) || value.windows.length > 4) {
        throw Object.assign(new Error('Invalid availability exception.'), { status: 400 });
      }
      return { date: value.date, windows: value.windows.map(window) };
    })
  };
}
export function withinAvailability(profile, starts, ends) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: profile.timezone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const weekly = JSON.parse(profile.availability);
  const exceptions = JSON.parse(profile.exceptions);
  for (let time = starts; time < ends; time += 60000) {
    const part = Object.fromEntries(formatter.formatToParts(time).map(p => [p.type, p.value]));
    const date = `${part.year}-${part.month}-${part.day}`;
    const local = `${part.hour}:${part.minute}`;
    const exception = exceptions.find(e => e.date === date);
    const windows = exception ? exception.windows : weekly.filter(w => w.day === days.indexOf(part.weekday));
    if (!windows.some(w => local >= w.start && local < w.end)) return false;
  }
  return true;
}
export function instant(value) {
  if (typeof value !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw Object.assign(new Error('Choose a valid time with an explicit time zone.'), { status: 400 });
  }
  return new Date(value).toISOString();
}
