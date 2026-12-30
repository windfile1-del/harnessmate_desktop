import { randomUUID, createHash } from 'node:crypto'

export const hash = text => createHash('sha256').update(text).digest('hex')
export function check(valid, message, status = 400) {
  if (!valid) throw Object.assign(new Error(message), { status })
}
export function string(value, limit = 16000) {
  check(typeof value === 'string' && value.trim() && value.length <= limit, '请填写有效内容，最多 ' + limit + ' 字符')
  return value.trim()
}
export const terminal = ['done','failed','cancelled','uncertain']
export const initial = () => ({
  agentId: randomUUID(), home: null, targets: [], devices: [], origins: [], memory: '',
  paused: false, autoWake: false, version: 0, sourceSeq: 0
})

// The cursor is the committed SQL sequence. A command receipt, its work and
// its client-visible events commit in a single synchronous transaction.
export function repository(db) {
  db.runMigration({component:'hm.plugin.personal-agent',targetVersion:1,up(tx) {
    tx.exec('CREATE TABLE IF NOT EXISTS pa_profile(id INTEGER PRIMARY KEY, body TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS pa_owned(turn TEXT PRIMARY KEY);' +
      'CREATE TABLE IF NOT EXISTS pa_feed(seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, body TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS pa_jobs(id TEXT PRIMARY KEY, state TEXT, due INTEGER, body TEXT NOT NULL);' +
      'CREATE INDEX IF NOT EXISTS pa_pending ON pa_jobs(state,due);' +
      'CREATE TABLE IF NOT EXISTS pa_receipts(id TEXT PRIMARY KEY, digest TEXT, result TEXT);' +
      'CREATE TABLE IF NOT EXISTS pa_links(id TEXT PRIMARY KEY, digest TEXT UNIQUE, label TEXT, expiry INTEGER);')
    tx.run('INSERT OR IGNORE INTO pa_profile VALUES(1,?)',[JSON.stringify(initial())])
  }})
  function wrap(tx) {
    const parse = row => row && JSON.parse(row.body)
    const profile = parse(tx.get('SELECT body FROM pa_profile WHERE id=1'))
    const emit = payload => tx.run('INSERT INTO pa_feed(at,body) VALUES(?,?)',[Date.now(),JSON.stringify(payload)])
    const job = id => parse(tx.get('SELECT body FROM pa_jobs WHERE id=?',[id]))
    const jobs = () => tx.query("SELECT body FROM pa_jobs WHERE state NOT IN ('done','failed','cancelled','uncertain') ORDER BY due,rowid").map(parse)
    const save = value => {
      value.updatedAt = Date.now()
      tx.run('INSERT INTO pa_jobs VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,due=excluded.due,body=excluded.body',
        [value.id,value.state,value.due,JSON.stringify(value)])
      const {input,request,output,nonce,...visible} = value
      emit({kind:'task',task:visible})
      return value
    }
    const message = (role,text,taskId,source='mate') => emit({kind:'message',role,text,taskId,source})
    function enqueue({target=profile.home, text, source, parent, due=Date.now(), repeat=0, wakeDepth=0, follow=false}) {
      check(target,'尚未配置个人会话')
      check(jobs().length < 128,'待处理任务已达 128 条，请先清理')
      const id = randomUUID()
      const value = {id, target, text, source, parent, repeat, follow, wakeDepth, due, step:0,
        createdAt:Date.now(), state:due>Date.now()?'scheduled':'queued'}
      message(source==='mate'?'system':'user',text,id,source)
      return save(value)
    }
    function configure(change, bump=true) {
      Object.assign(profile,change)
      if (bump) {
        profile.version++
        emit({kind:'settings', version:profile.version})
      }
      tx.run('UPDATE pa_profile SET body=? WHERE id=1',[JSON.stringify(profile)])
    }
    function feed(after) {
      const rows = tx.query('SELECT * FROM pa_feed WHERE seq>? ORDER BY seq LIMIT 101',[after])
      let bytes=0
      const events=[]
      for(const row of rows) {
        if(events.length===100 || bytes>500000) break
        events.push({seq:row.seq,at:row.at,...parse(row)})
        bytes+=row.body.length
      }
      return {events,more:events.length<rows.length,cursor:events.at(-1)?.seq??after}
    }
    function recent(n) {
      return tx.query("SELECT f.body FROM pa_feed f LEFT JOIN pa_jobs j ON j.id=json_extract(f.body,'$.taskId') WHERE json_extract(f.body,'$.kind')='message' AND (j.state IS NULL OR j.state IN ('done','failed','uncertain')) ORDER BY f.seq DESC LIMIT ?",[n]).map(parse).reverse()
    }
    function once(who, command, run) {
      const key = who + ':' + string(command.id,100)
      const digest = hash(JSON.stringify(command,Object.keys(command).sort()))
      const prior = tx.get('SELECT * FROM pa_receipts WHERE id=?',[key])
      if(prior) {
        check(prior.digest===digest,'此请求 ID 已用于不同操作',409)
        return JSON.parse(prior.result)
      }
      const result=run()
      tx.run('INSERT INTO pa_receipts VALUES(?,?,?)',[key,digest,JSON.stringify(result)])
      return result
    }
    return {tx,profile,configure,emit,message,save,job,jobs,enqueue,feed,recent,once}
  }
  return {
    read: fn=>db.runRead(tx=>fn(wrap(tx))),
    write: fn=>db.runImmediate(tx=>fn(wrap(tx)))
  }
}
