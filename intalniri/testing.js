import { store, field } from './store.js'
import { requireThat, token } from './security.js'

const allowed = new Set([
  'blockMember','unblockMember',
  'save',
  'edit',
  'create',
  'inquire',
  'ask',
  'answer',
  'pitch',
  'withdraw',
  'view',
  'accept',
  'reject',
  'message',
  'read',
  'confirm',
  'cancel',
  'check',
  'feedback',
  'report',
  'demoPass',
  'demoBoost',
])
const identifier = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : null

export function testing(path, config, live) {
  // No live sessions, conversations, payment references or identity material enter this store.
  const box = store(path, { ...config, demo: true, testing: true })
  const { db, get, all, run, transaction } = box
  db.exec(`
    CREATE TABLE IF NOT EXISTS test_runs(id TEXT PRIMARY KEY,actor TEXT,target TEXT,binding TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS test_audit(seq INTEGER PRIMARY KEY,at INTEGER,actor TEXT,target TEXT,
      run TEXT,action TEXT,resource TEXT,participant TEXT,status INTEGER);
    CREATE TRIGGER IF NOT EXISTS immutable_test_log BEFORE UPDATE ON test_audit
      BEGIN SELECT RAISE(ABORT,'Audit log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS keep_test_log BEFORE DELETE ON test_audit
      BEGIN SELECT RAISE(ABORT,'Audit log is append-only'); END;
  `)
  function record(r, a, b, status, result) {
    run(
      'INSERT INTO test_audit(at,actor,target,run,action,resource,participant,status) VALUES(?,?,?,?,?,?,?,?)',
      Date.now(),
      r.actor,
      r.target,
      r.id,
      a.slice(0, 64),
      identifier(result?.id) || identifier(b.id),
      identifier(b.uid),
      status,
    )
  }
  function expire() {
    transaction(() => {
      for (const r of all('SELECT * FROM test_runs WHERE expires<=?', Date.now())) {
        record(r, 'expired', {}, 410)
        run('DELETE FROM test_runs WHERE id=?', r.id)
      }
    })
  }
  expire()
  setInterval(expire, 60000).unref()
  function source(id) {
    const p = live.user(id) || live.get('SELECT * FROM test_profiles WHERE id=?', id)
    requireThat(
      p && !p.blocked && !(p.ban > Date.now()) && !live.admin(p),
      'Account unavailable for testing.',
      403,
    )
    return p
  }
  function prepare(p) {
    for (const f of live.all('SELECT * FROM fields'))
      run('INSERT OR IGNORE INTO fields VALUES(?,?,?)', f.id, f.label, f.description)
    if (box.user(p.id)) return
    run(
      'INSERT INTO users(id,name,age,score,until,photos,prompts) VALUES(?,?,?,?,?,?,?)',
      p.id,
      p.name,
      p.age,
      p.score ?? 100,
      p.until ?? 0,
      '["/images/42.webp"]',
      JSON.stringify(['Exploring the city', 'A neighborhood cafe', 'Live music']),
    )
    for (const answer of live.all('SELECT * FROM answers WHERE uid=?', p.id))
      run('INSERT INTO answers VALUES(?,?,?)', p.id, answer.fid, answer.value)
  }
  function snapshot(r, p) {
    const data = box.state(p)
    delete data.accounts
    data.me.admin = false
    return { ...data, testing: { id: r.id, expires: r.expires } }
  }
  function dispatch(s, id, a, b, guard) {
    const start = !id && a === 'startTest'
    const existing = id && get('SELECT * FROM test_runs WHERE id=?', id)
    const bound = existing && existing.binding === s?.id && existing.actor === s?.uid
    const r = bound
      ? existing
      : { actor: s?.uid || null, target: start ? identifier(b.uid) : null, id: token() }
    try {
      requireThat(s?.uid && live.admin(live.user(s.uid)), 'Administrator required.', 403)
      requireThat(start || bound, 'Testing session ended. Return to admin.', 410)
      requireThat(start || r.expires > Date.now(), 'Testing session expired.', 410)
      guard(a === 'ui' ? 'state' : a, b)
      return transaction(() => {
        let result
        if (a === 'endTest') {
          run('DELETE FROM test_runs WHERE id=?', r.id)
        } else {
          const original = source(field(r.target))
          if (start) {
            prepare(original)
            r.expires = Math.min(s.expires, Date.now() + 30 * 60000)
            run('INSERT INTO test_runs VALUES(?,?,?,?,?)', r.id, r.actor, r.target, s.id, r.expires)
          }
          const p = box.user(r.target)
          requireThat(p && !p.blocked && p.ban <= Date.now(), 'Test account restricted.', 403)
          if (start || a === 'state') result = snapshot(r, p)
          else if (a === 'openEvent') requireThat(box.event(field(b.id)), 'Listing unavailable.', 404)
          else if (a === 'ui') {
            requireThat(
              typeof b.control === 'string' && /^[a-zA-Z]{1,32}$/.test(b.control),
              'Invalid control.',
            )
          } else {
            requireThat(allowed.has(a), 'Unavailable in test mode.', 403)
            result = box.action(p, a, b)
          }
        }
        record(r, a === 'ui' ? `ui:${b.control}` : a, b, result?.denied?409:200, result)
        return result || {}
      })
    } catch (error) {
      record(r, a, b, error.status || 500)
      throw error
    }
  }
  function history(actor, b) {
    requireThat(live.admin(actor), 'Administrator required.', 403)
    const cursor = Number.isSafeInteger(b.before) ? b.before : Number.MAX_SAFE_INTEGER
    return all(
      `SELECT * FROM test_audit WHERE seq<? AND (? OR action<>'state' OR status<>200)
      ORDER BY seq DESC LIMIT 51`,
      cursor,
      Number(b.polls === true),
    )
  }
  function remove(uid) {
    transaction(() => {
      for (const r of all('SELECT * FROM test_runs WHERE target=? OR actor=?', uid, uid))
        record(r, 'revoked', {}, 403)
      run('DELETE FROM test_runs WHERE target=? OR actor=?', uid, uid)
      if (box.user(uid)) box.erase(uid)
    })
  }
  return { dispatch, history, remove }
}
