import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
assert.match(readFileSync('runtime/config/postal.yml', 'utf8'), /^  smtp_hostname: localhost\r?$/m);
function rails(input) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'web', 'bundle', 'exec', 'rails', 'runner', '-'], {
    input: `abort unless Postal::Config.postal.smtp_hostname == 'localhost'\n${input}`,
    encoding: 'utf8'
  }).trim().split('\n').at(-1);
}

const id = randomUUID();
const credential = rails(`
  owner = User.find_or_create_by!(email_address: "owner@postal-smoke.invalid") do |u|
    u.first_name = "Local"
    u.last_name = "Test"
    u.password = SecureRandom.hex(32)
    u.email_verified_at = Time.now
  end
  org = Organization.find_or_create_by!(owner: owner, name: "Local smoke test")
  s = org.servers.find_or_create_by!(name: "Smoke", mode: "Development")
  d = s.domains.find_or_create_by!(name: "postal-smoke.invalid", verification_method: "DNS") { |d| d.verified_at = Time.now }
  s.routes.find_or_create_by!(domain: d, name: "support", mode: "Hold", spam_mode: "Mark")
  puts s.credentials.create!(name: "${id}", type: "SMTP").key
`);
const tls = { ca: readFileSync('runtime/config/smtp.cert'), servername: 'localhost' };
try {
  const outgoing = nodemailer.createTransport({
    host: '127.0.0.1', port: 2465, secure: true, tls, auth: { user: 'website', pass: credential }
  });
  const incoming = nodemailer.createTransport({ host: '127.0.0.1', port: 2525, requireTLS: true, tls });
  const send = async (transport, from, to) => {
    const result = await transport.sendMail({ from, to, subject: id, text: 'Local Postal delivery test.' });
    assert.deepEqual(result.accepted, [to]);
  };
  await send(outgoing, 'accounts@postal-smoke.invalid', 'learner@example.invalid');
  await send(incoming, 'learner@example.invalid', 'support@postal-smoke.invalid');
  const directions = rails(`
    s = Server.find_by!(name: "Smoke", mode: "Development", organization: Organization.find_by!(name: "Local smoke test"))
    30.times do
      messages = s.message_db.messages(where: {subject: "${id}"})
      if messages.size == 2 && messages.all?(&:held)
        puts messages.map(&:scope).sort.join(",")
        break
      end
      sleep 1
    end
  `);
  assert.equal(directions, 'incoming,outgoing');
  console.log('Authenticated SMTPS submission and inbound STARTTLS route both held locally.');
} finally {
  rails(`Credential.find_by!(name: "${id}", type: "SMTP").destroy!`);
}
