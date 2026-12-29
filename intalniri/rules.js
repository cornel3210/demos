import { day } from './catalog.js'
import { requireThat } from './security.js'

export function cutoff(now, period) {
  if (period === 'week') return now - 7 * day
  const date = new Date(now)
  const d = date.getUTCDate()
  date.setUTCDate(0)
  date.setUTCDate(Math.min(d, date.getUTCDate()))
  return date.getTime()
}
export function quota(db, user, config, now) {
  const used = db
    .prepare('SELECT count(*) n FROM pitches WHERE uid=? AND sent>?')
    .get(user.id, cutoff(now, config.period)).n
  const pending = db.prepare("SELECT count(*) n FROM pitches WHERE uid=? AND status='pending'").get(user.id).n
  return { used, pending, limit: config.limit, period: config.period, pass: user.until > now }
}
export function apply(db, user, event, pitch, config, now) {
  requireThat(
    event.host !== user.id && event.state === 'open' && event.start > now + 6 * 3600000,
    'This listing is not available.',
  )
  requireThat(
    typeof pitch === 'string' && pitch.trim() && pitch.length <= 250,
    'Enter a pitch of up to 250 characters.',
  )
  const q = quota(db, user, config, now)
  requireThat(
    q.pass || q.used < q.limit,
    `You’ve used your ${q.limit} requests this ${q.period}. Only Pass holders can exceed this limit.`,
    409,
  )
  requireThat(q.pass || q.pending < 3, 'You already have three pending pitches.', 409)
  const prior = db.prepare('SELECT status FROM pitches WHERE uid=? AND eid=?').get(user.id, event.id)
  requireThat(!prior || prior.status === 'inquiry', 'This exchange is closed.', 409)
  db.prepare(
    `INSERT INTO pitches VALUES(?,?,?,?,?,?) ON CONFLICT(eid,uid)
    DO UPDATE SET pitch=excluded.pitch,sent=excluded.sent,status='pending',seen=0`,
  ).run(event.id, user.id, pitch.trim(), now, 'pending', 0)
}
export function distance(lat, lng, venue) {
  const rad = Math.PI / 180
  const a =
    Math.sin(((lat - venue[3]) * rad) / 2) ** 2 +
    Math.cos(lat * rad) * Math.cos(venue[3] * rad) * Math.sin(((lng - venue[4]) * rad) / 2) ** 2
  return 12742000 * Math.asin(Math.sqrt(a))
}
