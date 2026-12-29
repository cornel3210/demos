// Development-only mail sink: implicit-TLS SMTP on 465, inbox viewer on 8025.
import http from 'node:http'
import {SMTPServer} from 'smtp-server'
import {simpleParser} from 'mailparser'

const inbox = []
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]))

new SMTPServer({
  secure: true,
  authOptional: true,
  disabledCommands: ['AUTH'],
  onData(stream, session, done) {
    simpleParser(stream).then(mail => {
      inbox.unshift({at: new Date().toISOString(), to: mail.to?.text, subject: mail.subject, text: mail.text})
      inbox.length = Math.min(inbox.length, 50)
      done()
    }, done)
  },
}).listen(465, '0.0.0.0')

http.createServer((req, res) => {
  if (req.url === '/messages') {
    res.setHeader('Content-Type', 'application/json')
    return res.end(JSON.stringify(inbox))
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><title>Dev mail</title><meta http-equiv="refresh" content="5"><h1>Dev mail</h1>${
    inbox.map(m => `<pre>${esc(m.at)}\nTo: ${esc(m.to)}\nSubject: ${esc(m.subject)}\n\n${esc(m.text)}</pre><hr>`).join('') || '<p>No mail yet.</p>'}`)
}).listen(8025, '0.0.0.0', () => console.log('devmail ready'))
