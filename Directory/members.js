import {DatabaseSync} from 'node:sqlite'
import {mkdirSync} from 'node:fs'
import {dirname} from 'node:path'

export const roles=['owner','user']
export const subject=uid=>`hub:${uid}`

export function members(file){
  if(file!==':memory:')mkdirSync(dirname(file),{recursive:true})
  const db=new DatabaseSync(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_cursor(id INTEGER PRIMARY KEY,instance TEXT NOT NULL,seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS accounts(uid TEXT PRIMARY KEY,role TEXT NOT NULL,name TEXT NOT NULL,blocked INTEGER NOT NULL DEFAULT 0,joined INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS audit(at INTEGER NOT NULL,operator TEXT NOT NULL,target TEXT,action TEXT NOT NULL)`)
  const get=(sql,...args)=>db.prepare(sql).get(...args)
  const run=(sql,...args)=>db.prepare(sql).run(...args)
  return {
    db,
    account:uid=>get('SELECT uid,role,name,blocked FROM accounts WHERE uid=?',uid),
    add:(uid,role,name)=>run('INSERT OR IGNORE INTO accounts VALUES(?,?,?,0,?)',uid,role,name,Date.now()),
    block:(uid,value)=>run('UPDATE accounts SET blocked=? WHERE uid=?',Number(value),uid),
    remove:uid=>run('DELETE FROM accounts WHERE uid=?',uid),
    list:()=>db.prepare("SELECT uid,role,name,blocked,joined FROM accounts WHERE role<>'operator' ORDER BY joined DESC LIMIT 500").all(),
    audit:(operator,target,action)=>run('INSERT INTO audit VALUES(?,?,?,?)',Date.now(),operator,target,action),
    cursor:()=>get('SELECT instance,seq FROM identity_cursor'),
    start:instance=>run('INSERT INTO identity_cursor VALUES(1,?,0)',instance),
    advance:seq=>run('UPDATE identity_cursor SET seq=? WHERE id=1',seq),
    close:()=>db.close()
  }
}
