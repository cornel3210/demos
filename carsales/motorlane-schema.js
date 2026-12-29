import { createTables } from './content/records.js'

export async function initialize(db) {
  const local=db.dialect==='sqlite'
  const serial=local?'INTEGER PRIMARY KEY AUTOINCREMENT':'SERIAL PRIMARY KEY'
  await db.transaction(async tx=>{
    await createTables(tx,db.dialect,'cars','car')
    for (const table of [
      'favorites(uid INTEGER, car INTEGER, PRIMARY KEY(uid,car))',
      `searches(id ${serial}, uid INTEGER, name TEXT, criteria TEXT, enabled INTEGER)`,
      'alerts(uid INTEGER, car INTEGER, seen INTEGER DEFAULT 0, PRIMARY KEY(uid,car))',
      'admins(uid INTEGER PRIMARY KEY REFERENCES users(id))',
      `sectors(id ${serial}, city TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(city,name))`,
      'configuration(id INTEGER PRIMARY KEY, value TEXT)',
      'hub_state(id INTEGER PRIMARY KEY,instance TEXT,ack INTEGER)'
    ]) await tx.run(`CREATE TABLE IF NOT EXISTS ${table}`)
    if (local) {
      const columns=async table=>(await tx.all(`PRAGMA table_info(${table})`)).map(c=>c.name)
      if ((await columns('users')).includes('hash')) {
        if (await tx.one('SELECT 1 FROM users WHERE id>0 AND email IS NOT NULL')) throw Error('Existing accounts require explicit IdentityHub migration.')
        if ((await columns('setup')).length) {
          await tx.run('DELETE FROM admins WHERE uid IN (SELECT uid FROM setup)')
          await tx.run('DELETE FROM users WHERE id IN (SELECT uid FROM setup)')
          await tx.run('DROP TABLE setup')
        }
        await tx.run('DROP TABLE IF EXISTS sessions')
        await tx.run('ALTER TABLE users DROP COLUMN hash')
        await tx.run('ALTER TABLE users DROP COLUMN salt')
      }
      const cars=await columns('cars')
      if (!cars.includes('kind')) await tx.run("ALTER TABLE cars ADD COLUMN kind TEXT NOT NULL DEFAULT 'car'")
      if (!cars.includes('media')) await tx.run('ALTER TABLE cars ADD COLUMN media TEXT')
      if (!(await tx.one('PRAGMA user_version')).user_version) {
        if (await tx.one("SELECT 1 FROM cars WHERE length(json_extract(details, '$.zip'))=5 LIMIT 1") ||
          await tx.one("SELECT 1 FROM searches WHERE criteria LIKE '%miles%' OR length(json_extract(criteria, '$.zip'))=5 LIMIT 1")) {
          throw Error('Folosește o bază de date separată pentru România.')
        }
        await tx.run('PRAGMA user_version=1')
      } else await tx.run("INSERT INTO configuration(id,value) VALUES(2,'seeded') ON CONFLICT DO NOTHING")
    }
    await tx.run('CREATE INDEX IF NOT EXISTS postings_by_owner ON cars(owner,kind)')
    if ((await tx.run("INSERT INTO configuration(id,value) VALUES(2,'seeded') ON CONFLICT DO NOTHING")).changes) {
      for (let i=1;i<=6;i++) await tx.run('INSERT INTO sectors(city,name) VALUES(?,?) ON CONFLICT DO NOTHING','București',`Sector ${i}`)
    }
  })
}
