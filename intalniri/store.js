import { DatabaseSync } from 'node:sqlite'
import { randomBytes, createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import { day, nyDate, nyTime, examples, venues } from './catalog.js'
import { apply, quota, distance } from './rules.js'
import { token, requireThat } from './security.js'
import {storage} from './identityhub/storage.js'

const hour = 3600000
export function field(value, max = 80) {
  requireThat(
    typeof value === 'string' && value.trim() && value.length <= max,
    'Check the required fields and their lengths.',
  )
  return value.trim()
}
export function store(path, config) {
  const db = new DatabaseSync(path)
  const key = createHash('sha256')
    .update(config.secret + '-chat')
    .digest()
  const get = (sql, ...args) => db.prepare(sql).get(...args)
  const all = (sql, ...args) => db.prepare(sql).all(...args)
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE,verification TEXT UNIQUE,
      name TEXT,age INTEGER,sex TEXT,preference TEXT,prompts TEXT,photos TEXT,
      score INTEGER DEFAULT 100,until INTEGER DEFAULT 0,blocked INTEGER DEFAULT 0,ban INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY,uid TEXT,photo BLOB);
    CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,host TEXT,title TEXT,venue INTEGER,start INTEGER,
      hours INTEGER,cost INTEGER,prompt TEXT,state TEXT DEFAULT 'open',guest TEXT,deadline INTEGER,
      hc INTEGER DEFAULT 0,gc INTEGER DEFAULT 0,hi INTEGER DEFAULT 0,gi INTEGER DEFAULT 0,boost INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS upcoming ON events(start);
    CREATE TABLE IF NOT EXISTS pitches(eid TEXT,uid TEXT,pitch TEXT,sent INTEGER,status TEXT,seen INTEGER,PRIMARY KEY(eid,uid));
    CREATE INDEX IF NOT EXISTS history ON pitches(uid,sent);
    CREATE TABLE IF NOT EXISTS saved(uid TEXT,eid TEXT,PRIMARY KEY(uid,eid));
    CREATE TABLE IF NOT EXISTS messages(eid TEXT,uid TEXT,body TEXT,at INTEGER,seen INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS questions(id TEXT PRIMARY KEY,eid TEXT,applicant TEXT,author TEXT,question TEXT,answer TEXT,at INTEGER);
    CREATE INDEX IF NOT EXISTS checks ON questions(eid,applicant,author);
    CREATE TABLE IF NOT EXISTS reports(eid TEXT,uid TEXT,target TEXT,reason TEXT,at INTEGER,PRIMARY KEY(eid,uid));
    CREATE TABLE IF NOT EXISTS feedback(eid TEXT,uid TEXT,ratings TEXT,PRIMARY KEY(eid,uid));
    CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY,uid TEXT);
    CREATE TABLE IF NOT EXISTS subscriptions(uid TEXT PRIMARY KEY,customer TEXT,subscription TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS admin_log(actor TEXT,action TEXT,target TEXT,at INTEGER);
    CREATE TABLE IF NOT EXISTS terminated(fingerprint TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS test_profiles(id TEXT PRIMARY KEY,name TEXT,age INTEGER,blocked INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS fields(id TEXT PRIMARY KEY,label TEXT UNIQUE COLLATE NOCASE,description TEXT);
    CREATE TABLE IF NOT EXISTS answers(uid TEXT,fid TEXT,value TEXT,PRIMARY KEY(uid,fid));
    CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY,uid TEXT,kind TEXT,at INTEGER,sent INTEGER DEFAULT 0,retry INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS pending(uid TEXT PRIMARY KEY,handle TEXT UNIQUE,submitted INTEGER,identity TEXT,details TEXT);
    CREATE TABLE IF NOT EXISTS fingerprints(uid TEXT PRIMARY KEY,document TEXT UNIQUE,person TEXT);
    CREATE TABLE IF NOT EXISTS auth_links(uid TEXT PRIMARY KEY,issuer TEXT,subject TEXT,UNIQUE(issuer,subject));
    CREATE TABLE IF NOT EXISTS member_blocks(uid TEXT,target TEXT,PRIMARY KEY(uid,target));
    CREATE TABLE IF NOT EXISTS proofs(eid TEXT PRIMARY KEY,uid TEXT,image TEXT UNIQUE,reference TEXT UNIQUE);
    CREATE TRIGGER IF NOT EXISTS report_alert AFTER INSERT ON reports BEGIN
      INSERT INTO alerts(uid,kind,at) VALUES(new.target,'Member safety report',new.at);
    END;
  `)
  const user = (id) => get('SELECT * FROM users WHERE id=?', id)
  const event = (id) => get('SELECT * FROM events WHERE id=?', id)
  function addEvent(host, title, venue, start, hours, cost, prompt, id = token()) {
    run(
      'INSERT INTO events(id,host,title,venue,start,hours,cost,prompt) VALUES(?,?,?,?,?,?,?,?)',
      id,
      host,
      title,
      venue,
      start,
      hours,
      cost,
      prompt,
    )
    return id
  }
  if (config.demo && !user('you')) {
    function seed(id, name, age, photo) {
      run(
        `INSERT OR IGNORE INTO users(id,name,age,photos,prompts) VALUES(?,?,?,?,?)`,
        id,
        name,
        age,
        JSON.stringify([`/images/${photo}.webp`]),
        JSON.stringify([
          'Exploring the city on foot',
          'A tiny neighborhood restaurant',
          'Live music and good company',
        ]),
      )
    }
    seed('you', 'Jamie', 29, 32)
    examples.forEach(([title, time, prompt, cost, name, age, photo], i) => {
      seed(name, name, age, photo)
      addEvent(
        name,
        title,
        i,
        nyTime(nyDate(Date.now() + day * [1, 1, 2, 2, 3, 4, 4, 5, 6, 7, 8, 10][i]), time),
        2,
        cost,
        prompt,
        'sample' + i,
      )
    })
    const id = addEvent(
      'you',
      'Pasta making class',
      12,
      nyTime(nyDate(Date.now() + 5 * day), '18:00'),
      2,
      1,
      'What would you love to learn to cook?',
    )
    for (const [name, pitch] of [
      ['James', 'Handmade ravioli! I’ll bring my best attempt at an Italian accent.'],
      ['Olivia', 'I’ve mastered the sauce, but never made fresh pasta.'],
    ])
      apply(db, user(name), event(id), pitch, config, Date.now())
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function crypt(value, read = false) {
    if (read) {
      const [iv, tag, body] = value.split('.').map((x) => Buffer.from(x, 'base64'))
      const cipher = createDecipheriv('aes-256-gcm', key, iv)
      cipher.setAuthTag(tag)
      return Buffer.concat([cipher.update(body), cipher.final()]).toString()
    }
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(value), cipher.final()])
    return [iv, cipher.getAuthTag(), body].map((x) => x.toString('base64')).join('.')
  }
  function score(uid, delta, ban = 0) {
    run(
      'UPDATE users SET score=score+?, blocked=CASE WHEN score+?<65 THEN 1 ELSE blocked END,ban=max(ban,?) WHERE id=?',
      delta,
      delta,
      ban,
      uid,
    )
  }
  function expire(now = Date.now()) {
    transaction(() => {
      for (const e of all("SELECT * FROM events WHERE state='matched' AND deadline<=?", now)) {
        if (!e.hc) score(e.host, -3)
        if (!e.gc) score(e.guest, -3)
        run("UPDATE pitches SET status='expired' WHERE eid=? AND status='accepted'", e.id)
        run("UPDATE events SET state='open',guest=NULL,deadline=NULL,hc=0,gc=0 WHERE id=?", e.id)
        run('DELETE FROM messages WHERE eid=?', e.id)
      }
      for (const e of all("SELECT * FROM events WHERE state='confirmed' AND start<?", now - 45 * 60000)) {
        if (!e.hi) score(e.host, -35, now + 7 * day)
        if (!e.gi) score(e.guest, -35, now + 7 * day)
        run("UPDATE events SET state='missed' WHERE id=?", e.id)
      }
      run("UPDATE events SET state='expired' WHERE state='open' AND start<=?", now + 6 * hour)
      run(
        "UPDATE pitches SET status='expired' WHERE status IN ('inquiry','pending') AND eid IN (SELECT id FROM events WHERE state='expired')",
      )
      run(
        'DELETE FROM messages WHERE eid IN (SELECT id FROM events WHERE start+hours*3600000+?<=?)',
        72 * hour,
        now,
      )
      run(
        'DELETE FROM questions WHERE eid IN (SELECT id FROM events WHERE start+hours*3600000+?<=?)',
        72 * hour,
        now,
      )
    })
  }
  expire()
  setInterval(expire, 30000).unref()
  const admin = (u) =>
    !!u &&
    !u.blocked &&
    u.ban <= Date.now() &&
    (config.demo ? u.id === 'you' : u.verification==='local-operator')
  function blocked(a,b){
    return !!get('SELECT 1 FROM member_blocks WHERE (uid=? AND target=?) OR (uid=? AND target=?)',a,b,b,a)
  }
  const fingerprint = (email) =>
    createHmac('sha256', config.secret)
      .update('terminated:' + email)
      .digest('hex')
  const terminated = (email) => !!get('SELECT 1 FROM terminated WHERE fingerprint=?', fingerprint(email))
  function saveFields(uid, values = {}) {
    for (const f of all('SELECT id FROM fields')) {
      if (!Object.hasOwn(values, f.id)) continue
      const value = values[f.id]
      requireThat(typeof value === 'string' && value.length <= 160)
      if (value.trim()) run('INSERT OR REPLACE INTO answers VALUES(?,?,?)', uid, f.id, value.trim())
      else run('DELETE FROM answers WHERE uid=? AND fid=?', uid, f.id)
    }
  }
  function profile(u) {
    if (!u) return { name: 'Deleted account', photos: [], prompts: [] }
    return {
      id: u.id,
      name: u.name,
      age: u.age,
      photos: JSON.parse(u.photos),
      prompts: JSON.parse(u.prompts),
      score: u.score,
      fields: all('SELECT fid,label,value FROM answers JOIN fields ON fields.id=fid WHERE uid=?', u.id),
    }
  }
  function state(u) {
    const now = Date.now(),
      id = u?.id || ''
    const events = all(
      `SELECT e.*,p.status,p.seen,p.pitch,s.uid saved FROM events e JOIN users h ON h.id=e.host
      LEFT JOIN pitches p ON p.eid=e.id AND p.uid=? LEFT JOIN saved s ON s.eid=e.id AND s.uid=?
      WHERE (e.state='open' AND e.start>? AND e.start<=? AND h.blocked=0 AND h.ban<=?)
      OR e.host=? OR e.guest=? OR p.uid IS NOT NULL OR s.uid IS NOT NULL
      ORDER BY e.boost>? DESC,e.start`,
      id,
      id,
      now + 6 * hour,
      now + 14 * day,
      now,
      id,
      id,
      now,
    )
    const feed = events.filter(e=>!id||!blocked(id,e.host===id?e.guest:e.host)).map((e) => {
      const owner = e.host === id,
        member = owner || e.guest === id
      const v = venues[e.venue]
      const item = {
        id: e.id,
        title: e.title,
        start: e.start,
        hours: e.hours,
        cost: e.cost,
        prompt: e.prompt,
        venue: e.venue,
        state: e.state,
        host: profile(user(e.host)),
        saved: !!e.saved,
        status: e.status,
        pitch: e.pitch,
        seen: u?.until > now && !!e.seen,
        boost: e.boost > now,
        screened:!!get('SELECT 1 FROM proofs WHERE eid=?',e.id),
      }
      if(!id&&!config.demo){
        item.host={id:e.host,name:'Member',age:'18+',photos:['/placeholder.svg'],prompts:[],fields:[]}
      }
      const questions = (uid) =>
        all(
          'SELECT id,author,question,answer FROM questions WHERE eid=? AND applicant=? ORDER BY at',
          e.id,
          uid,
        ).map((q) => ({ ...q, question: crypt(q.question, true), answer: q.answer && crypt(q.answer, true) }))
      if (['inquiry', 'pending'].includes(e.status)) item.questions = questions(id)
      if (owner)
        item.applicants = all(
          `SELECT p.*,u.until>? priority FROM pitches p JOIN users u ON p.uid=u.id
        WHERE eid=? AND p.status IN ('pending','inquiry') AND u.blocked=0 AND u.ban<=? ORDER BY priority DESC,sent`,
          now,
          e.id,
          now,
        ).filter(p=>!blocked(id,p.uid)).map((p) => ({ ...p, person: profile(user(p.uid)), questions: questions(p.uid) }))
      if (member && e.guest)
        Object.assign(item, {
          guest: profile(user(e.guest)),
          deadline: e.deadline,
          confirmed: owner ? e.hc : e.gc,
          checked: owner ? e.hi : e.gi,
          address: ['confirmed', 'completed'].includes(e.state) ? v[2] : null,
          rated: !!get('SELECT 1 FROM feedback WHERE eid=? AND uid=?', e.id, id),
          messages: all('SELECT uid,body,at,seen FROM messages WHERE eid=? ORDER BY at', e.id).map((m) => ({
            ...m,
            body: crypt(m.body, true),
            seen: u.until > now && !!m.seen,
          })),
        })
      return item
    })
    return {
      demo: config.demo,
      fields: all('SELECT * FROM fields'),
      venues: venues.map(([name, area, , , , category, img]) => ({ name, area, category, img })),
      me: u
        ? {
            ...profile(u),
            ...quota(db, u, config, now),
            admin: admin(u),
            sex: u.sex,
            preference: u.preference,
            blocks:all('SELECT target id,name FROM member_blocks JOIN users ON users.id=target WHERE uid=?',id),
            notifications:all('SELECT kind,at FROM alerts WHERE uid=? ORDER BY id DESC LIMIT 5',id),
          }
        : null,
      events: feed,
      accounts: config.demo ? all('SELECT id,name FROM users') : undefined,
    }
  }
  function erase(id) {
    run('DELETE FROM member_blocks WHERE target=?',id)
    if(!config.testing&&!config.externalIdentity)run('DELETE FROM passkeys WHERE uid=?',id)
    run('DELETE FROM proofs WHERE eid IN (SELECT id FROM events WHERE host=? OR guest=?)',id,id)
    run('DELETE FROM questions WHERE applicant=?', id)
    for (const table of ['messages', 'saved', 'pitches', 'feedback', 'reports', 'questions'])
      run(`DELETE FROM ${table} WHERE eid IN (SELECT id FROM events WHERE host=? OR guest=?)`, id, id)
    run('DELETE FROM events WHERE host=? OR guest=?', id, id)
    for (const table of [
      'photos',
      'alerts','member_blocks','fingerprints','auth_links',
      ...(config.testing||config.externalIdentity ? [] : ['sessions', 'activity']),
      'pitches',
      'saved',
      'feedback',
      'reports',
      'payments',
      'answers',
      'subscriptions',
    ])
      run(`DELETE FROM ${table} WHERE uid=?`, id)
    run('DELETE FROM reports WHERE target=?', id)
    run('DELETE FROM users WHERE id=?', id)
  }
  function manage(u, a, b) {
    requireThat(admin(u), 'Not authorized.', 403)
    const now = Date.now()
    const audit = (target) => run('INSERT INTO admin_log VALUES(?,?,?,?)', u.id, a, target, now)
    if (a === 'admin') {
      const q = String(b.search || '')
        .trim()
        .slice(0, 100)
        .toLowerCase()
      return {
        pending:all('SELECT uid,submitted FROM pending ORDER BY submitted LIMIT 100'),
        alerts:all('SELECT id,uid,kind,at FROM alerts ORDER BY id DESC LIMIT 100'),
        reports: all('SELECT * FROM reports ORDER BY at DESC LIMIT 100'),
        activity: config.externalIdentity?[]:all(`SELECT uid,action,count(*) count,max(at) latest FROM activity WHERE uid IS NOT NULL
          GROUP BY uid,action ORDER BY latest DESC LIMIT 200`),
        log: all('SELECT * FROM admin_log ORDER BY at DESC LIMIT 100'),
        users: all(
          `SELECT * FROM (SELECT id,name,age,email,blocked OR ban>? blocked,0 test FROM users
          UNION ALL SELECT id,name,age,NULL,blocked,1 FROM test_profiles)
          WHERE instr(lower(name || ' ' || coalesce(email,'') || ' ' || id),?)>0
          ORDER BY blocked DESC,test DESC,name LIMIT 100`,
          now,
          q,
        ),
      }
    }
    if (a === 'addField') {
      const label = field(b.label, 48),
        description = field(b.description, 240)
      requireThat(
        !get('SELECT 1 FROM fields WHERE label=?', label) && get('SELECT count(*) n FROM fields').n < 24,
        'Field already exists or limit reached.',
      )
      const fid = token()
      run('INSERT INTO fields VALUES(?,?,?)', fid, label, description)
      audit(fid)
      return
    }
    if (a === 'testProfile') {
      requireThat(Number.isInteger(b.age) && b.age >= 18 && b.age <= 120)
      const tid = token()
      run('INSERT INTO test_profiles(id,name,age) VALUES(?,?,?)', tid, field(b.name, 30), b.age)
      saveFields(tid, b.fields)
      audit(tid)
      return
    }
    const id = field(b.uid),
      real = user(id),
      fake = get('SELECT * FROM test_profiles WHERE id=?', id)
    requireThat((real || fake) && id !== u.id && real?.verification!=='local-operator', 'Choose a different account.', 403)
    audit(id)
    if (a === 'viewAs') {
      const view = state(real || { ...fake, score: 100, photos: '["/images/42.webp"]', prompts: '[]' })
      delete view.accounts
      delete view.me.sex
      delete view.me.preference
      delete view.me.blocks
      delete view.me.notifications
      view.me.admin = false
      view.viewing = true
      for (const e of view.events) {
        delete e.pitch
        delete e.address
        delete e.deadline
        if (e.guest) e.messages = []
        if (e.applicants) e.applicants = e.applicants.map(() => ({}))
        delete e.questions
      }
      return view
    }
    if (a === 'terminate') {
      requireThat(b.confirm === 'TERMINATE', 'Type TERMINATE to confirm.')
      if (fake) {
        run('DELETE FROM test_profiles WHERE id=?', id)
        run('DELETE FROM answers WHERE uid=?', id)
      } else {
        if (real.email) run('INSERT OR IGNORE INTO terminated VALUES(?)', fingerprint(real.email))
        erase(id)
      }
      return
    }
    requireThat(['block', 'release'].includes(a))
    const blocked = Number(a === 'block')
    if (fake) run('UPDATE test_profiles SET blocked=? WHERE id=?', blocked, id)
    else {
      run('UPDATE users SET blocked=?,ban=0 WHERE id=?', blocked, id)
      if (blocked&&!config.externalIdentity) run('DELETE FROM sessions WHERE uid=?', id)
    }
  }
  function action(u, a, b, verifiedScan = false) {
    const now = Date.now(),
      id = u.id
    if (['admin', 'block', 'release', 'terminate', 'viewAs', 'addField', 'testProfile'].includes(a))
      return manage(u, a, b)
    requireThat(u.verification!=='local-operator','Use Test as for member actions.',403)
    if (a === 'export')
      return {
        ...state(u),
        email: u.email,
        requests: all('SELECT * FROM pitches WHERE uid=?', id),
        activity: config.externalIdentity?[]:all('SELECT action,at FROM activity WHERE uid=?', id),
        feedback: all('SELECT * FROM feedback WHERE uid=?', id),
        photos: all('SELECT photo FROM photos WHERE uid=? AND photo IS NOT NULL', id).map((r) =>
          Buffer.from(r.photo).toString('base64'),
        ),
      }
    if (a === 'erase') {
      requireThat(!config.demo && b.confirm === 'DELETE', 'Type DELETE to erase a live account.')
      return erase(id)
    }
    requireThat(!u.blocked && u.ban <= now, 'Account restricted. Contact support.', 403)
    if(a==='blockMember'||a==='unblockMember'){
      const target=field(b.uid),p=user(target)
      requireThat(p&&p.id!==id&&p.verification!=='local-operator')
      if(a==='unblockMember'){run('DELETE FROM member_blocks WHERE uid=? AND target=?',id,target);return}
      run('INSERT OR IGNORE INTO member_blocks VALUES(?,?)',id,target)
      run(`UPDATE pitches SET status='cancelled' WHERE status IN ('pending','inquiry','accepted') AND
        ((uid=? AND eid IN (SELECT id FROM events WHERE host=?)) OR (uid=? AND eid IN (SELECT id FROM events WHERE host=?)))`,id,target,target,id)
      run(`UPDATE events SET state='cancelled' WHERE state IN ('matched','confirmed') AND ((host=? AND guest=?) OR (host=? AND guest=?))`,id,target,target,id)
      return
    }
    if (a === 'edit') {
      requireThat(b.prompts?.length === 3)
      saveFields(id, b.fields)
      run(
        'UPDATE users SET name=?,preference=?,prompts=? WHERE id=?',
        field(b.name, 30),
        field(b.preference),
        JSON.stringify(b.prompts.map((p) => field(p, 160))),
        id,
      )
      return
    }
    if (a === 'create') {
      const start = nyTime(b.date, b.time)
      requireThat(
        Number.isInteger(b.venue) &&
          venues[b.venue] &&
          [0, 1, 2].includes(b.cost) &&
          Number.isInteger(b.hours) &&
          b.hours >= 1 &&
          b.hours <= 12,
      )
      requireThat(
        start > now + 6 * hour && start <= now + 14 * day,
        'Choose a time more than 6 hours and up to 14 days from now, in New York.',
      )
      let proof
      if(b.proof){
        const {image,reference,venue,date}=b.proof
        requireThat([image,reference].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)),'Missing proof fingerprints.')
        const digest=v=>createHmac('sha256',config.secret).update('ticket:'+v).digest('hex')
        proof=[digest(image),digest(reference)]
        const duplicate=get('SELECT 1 FROM proofs WHERE image=? OR reference=?',...proof)
        if(duplicate||venue!==b.venue||date!==b.date){
          run('INSERT INTO alerts(uid,kind,at) VALUES(?,?,?)',id,duplicate?'Duplicate ticket':'Ticket date or venue mismatch',now)
          return {denied:'Ticket already used or mismatched. Check the original reservation.'}
        }
      }
      const eid=addEvent(id,field(b.title,65),b.venue,start,b.hours,b.cost,field(b.prompt,160))
      if(proof)run('INSERT INTO proofs VALUES(?,?,?,?)',eid,id,...proof)
      return {id:eid}
    }
    if (a === 'demoPass' && config.demo) {
      run('UPDATE users SET until=? WHERE id=?', u.until > now ? 0 : now + 30 * day, id)
      return
    }
    const e = event(field(b.id))
    requireThat(e, 'Listing unavailable.', 404)
    requireThat(!blocked(id,e.host===id?e.guest:e.host)&&!(e.host===id&&typeof b.uid==='string'&&blocked(id,b.uid)),'Unavailable.',403)
    const host = e.host === id,
      member = host || e.guest === id,
      open = e.state === 'open' && e.start > now + 6 * hour
    requireThat(
      member || open || get('SELECT 1 FROM pitches WHERE uid=? AND eid=?', id, e.id),
      'Unavailable.',
      403,
    )
    if (a === 'save') {
      if (b.saved) run('INSERT OR IGNORE INTO saved VALUES(?,?)', id, e.id)
      else run('DELETE FROM saved WHERE uid=? AND eid=?', id, e.id)
      return
    }
    if (a === 'pitch' || a === 'inquire') {
      const h = user(e.host)
      requireThat(!h.blocked && h.ban <= now)
      if (a === 'inquire') {
        requireThat(open && !host && !get('SELECT 1 FROM pitches WHERE eid=? AND uid=?', e.id, id))
        run("INSERT INTO pitches VALUES(?,?,'',0,'inquiry',0)", e.id, id)
        a = 'ask'
      } else return apply(db, u, e, b.pitch, config, now)
    }
    if (a === 'withdraw') {
      run(
        "UPDATE pitches SET status='withdrawn' WHERE eid=? AND uid=? AND status IN ('pending','inquiry')",
        e.id,
        id,
      )
      return
    }
    if (a === 'ask' || a === 'answer') {
      const applicant = host ? field(b.uid) : id
      requireThat(
        open && get("SELECT 1 FROM pitches WHERE eid=? AND uid=? AND status='inquiry'", e.id, applicant),
        'Q&A closes when the request is submitted or declined.',
        403,
      )
      const encrypted = crypt(field(b.text, 250))
      if (a === 'ask') {
        requireThat(
          get(
            'SELECT count(*) n FROM questions WHERE eid=? AND applicant=? AND author=?',
            e.id,
            applicant,
            id,
          ).n < 3,
          'You’ve asked all three questions.',
          409,
        )
        run('INSERT INTO questions VALUES(?,?,?,?,?,NULL,?)', token(), e.id, applicant, id, encrypted, now)
      } else {
        requireThat(
          run(
            'UPDATE questions SET answer=? WHERE id=? AND eid=? AND applicant=? AND author<>? AND answer IS NULL',
            encrypted,
            field(b.question),
            e.id,
            applicant,
            id,
          ).changes === 1,
          'Only the recipient can reply once.',
          403,
        )
      }
      return
    }
    if (host && open) {
      if (a === 'view') {
        run('UPDATE pitches SET seen=1 WHERE eid=?', e.id)
        return
      }
      if (a === 'demoBoost' && config.demo) {
        run('UPDATE events SET boost=? WHERE id=?', now + 12 * hour, e.id)
        return
      }
      if (a === 'accept' || a === 'reject') {
        const p = user(field(b.uid))
        const pitch = get('SELECT status FROM pitches WHERE eid=? AND uid=?', e.id, b.uid)
        requireThat(
          p &&
            !p.blocked &&
            p.ban <= now &&
            (pitch?.status === 'pending' || (a === 'reject' && pitch?.status === 'inquiry')),
        )
        if (a === 'reject') run("UPDATE pitches SET status='rejected' WHERE eid=? AND uid=?", e.id, p.id)
        else {
          run(
            "UPDATE events SET state='matched',guest=?,deadline=? WHERE id=?",
            p.id,
            Math.min(now + 48 * hour, e.start - 6 * hour),
            e.id,
          )
          run(
            "UPDATE pitches SET status=CASE WHEN uid=? THEN 'accepted' ELSE 'rejected' END WHERE eid=? AND status IN ('inquiry','pending')",
            p.id,
            e.id,
          )
        }
        return
      }
    }
    if (a === 'report') {
      const target = host ? field(b.uid) : e.host
      requireThat(!host || get('SELECT 1 FROM pitches WHERE uid=? AND eid=?', target, e.id))
      requireThat(!get('SELECT 1 FROM reports WHERE uid=? AND eid=?', id, e.id), 'Already reported.')
      run('INSERT INTO reports VALUES(?,?,?,?,?)', e.id, id, target, field(b.reason, 500), now)
      if (get('SELECT count(DISTINCT uid) n FROM reports WHERE target=?', target).n >= 2)
        run('UPDATE users SET blocked=1 WHERE id=?', target)
      return
    }
    requireThat(member, 'Only participants can do that.', 403)
    if (a === 'cancel' && (open || ['matched', 'confirmed'].includes(e.state))) {
      if (e.guest && e.start - now < 12 * hour) score(id, -15)
      run("UPDATE events SET state='cancelled' WHERE id=?", e.id)
      run(
        "UPDATE pitches SET status='cancelled' WHERE eid=? AND status IN ('pending','accepted','inquiry')",
        e.id,
      )
      return
    }
    requireThat(e.guest && ['matched', 'confirmed', 'completed'].includes(e.state))
    if (a === 'message' || a === 'read') {
      requireThat(now < e.start + (72 + e.hours) * hour, 'Conversation archived.')
      run('UPDATE messages SET seen=1 WHERE eid=? AND uid<>?', e.id, id)
      if (a === 'message')
        run(
          'INSERT INTO messages(eid,uid,body,at) VALUES(?,?,?,?)',
          e.id,
          id,
          crypt(field(b.message, 1000)),
          now,
        )
    } else if (a === 'confirm') {
      requireThat(e.state === 'matched' && now < e.deadline, 'Confirmation expired.')
      run(`UPDATE events SET ${host ? 'hc' : 'gc'}=1 WHERE id=?`, e.id)
      run("UPDATE events SET state='confirmed' WHERE id=? AND hc=1 AND gc=1", e.id)
    } else if (a === 'check') {
      requireThat(
        e.state === 'confirmed' && Math.abs(now - e.start) <= 45 * 60000,
        'Check in within 45 minutes of the start.',
      )
      requireThat(
        verifiedScan ||
          (Number.isFinite(b.lat) &&
            Number.isFinite(b.lng) &&
            Math.abs(b.lat) <= 90 &&
            Math.abs(b.lng) <= 180 &&
            distance(b.lat, b.lng, venues[e.venue]) <= 100),
        'Check in within 100 meters of the venue.',
      )
      run(`UPDATE events SET ${verifiedScan ? 'hi=1,gi=1' : host ? 'hi=1' : 'gi=1'} WHERE id=?`, e.id)
      if (run("UPDATE events SET state='completed' WHERE id=? AND hi=1 AND gi=1", e.id).changes) {
        score(e.host, 2)
        score(e.guest, 2)
      }
    } else if (a === 'feedback') {
      requireThat(
        e.state === 'completed' &&
          Array.isArray(b.ratings) &&
          b.ratings.length === 3 &&
          b.ratings.every((n) => [1, 2, 3, 4, 5].includes(n)),
      )
      run('INSERT OR IGNORE INTO feedback VALUES(?,?,?)', e.id, id, JSON.stringify(b.ratings))
    } else requireThat(false, 'Action unavailable.')
  }
  return {
    crypt,blocked,
    portraits:storage(db,'portraits',config.demo?{}:config.env||{}),
    db,
    user,
    event,
    get,
    all,
    run,
    transaction,
    state,
    action,
    expire,
    saveFields,
    terminated,
    admin,
    erase,
  }
}
