require "openssl"
require "securerandom"
require "yaml"

Dir.chdir(__dir__)
host, cert_path, key_path = ARGV
local = ARGV == ["localhost"]
renew = host == "renew"
unless local || (ARGV.length == 3 && (renew || (host.include?(".") && host.split(".", -1).all? { |part| part.match?(/\A[a-z0-9][a-z0-9-]{0,62}\z/) })))
  abort "Usage: setup.rb localhost | setup.rb mail.example.org fullchain.pem privkey.pem | setup.rb renew fullchain.pem privkey.pem"
end
abort "Already initialized; use renew for certificate replacement." if !renew && (File.exist?("runtime") || File.exist?(".env"))
if renew
  host = YAML.safe_load_file("runtime/config/postal.yml").fetch("postal").fetch("smtp_hostname")
  abort "Local test configuration; use a separate production installation." if host == "localhost"
end

if local
  key = OpenSSL::PKey::RSA.new(2048)
  cert = OpenSSL::X509::Certificate.new
  cert.version = 2
  cert.serial = SecureRandom.random_number(2**128)
  cert.subject = cert.issuer = OpenSSL::X509::Name.parse("/CN=localhost")
  cert.public_key = key.public_key
  cert.not_before = Time.now - 60
  cert.not_after = Time.now + 30 * 86400
  cert.add_extension(OpenSSL::X509::ExtensionFactory.new.create_extension("subjectAltName", "DNS:localhost,IP:127.0.0.1"))
  cert.sign(key, OpenSSL::Digest::SHA256.new)
  chain = cert.to_pem
else
  chain = File.read(cert_path)
  cert = OpenSSL::X509::Certificate.new(chain)
  key = OpenSSL::PKey.read(File.read(key_path))
  abort "Certificate does not match host, key or current time." unless cert.check_private_key(key) &&
    OpenSSL::SSL.verify_certificate_identity(cert, host) && (cert.not_before..cert.not_after).cover?(Time.now)
end

File.umask(0077)
def save(path, content, uid = 999)
  File.write(path + ".new", content)
  File.chown(uid, nil, path + ".new")
  File.rename(path + ".new", path)
end

unless renew
  Dir.mkdir("runtime")
  { "config" => 999, "db" => 999, "edge" => 99 }.each do |dir, uid|
    Dir.mkdir("runtime/#{dir}")
    File.chown(uid, nil, "runtime/#{dir}")
  end
  password = SecureRandom.hex(32)
  save("runtime/db/root-password", SecureRandom.hex(32))
  save("runtime/db/password", password)
  save("runtime/config/signing.key", OpenSSL::PKey::RSA.new(2048).to_pem)
  db = { "host" => "db", "username" => "postal", "password" => password }
  config = {
    "version" => 2,
    "postal" => { "web_hostname" => local ? "localhost:8443" : host, "web_protocol" => "https", "smtp_hostname" => host },
    "web_server" => { "default_bind_address" => "0.0.0.0" },
    "main_db" => db.merge("database" => "postal"),
    "message_db" => db.merge("database_name_prefix" => "postal"),
    "smtp_server" => { "default_bind_address" => "0.0.0.0", "default_port" => 2525, "tls_enabled" => true },
    "dns" => { "mx_records" => [host], "spf_include" => "spf.#{host}", "return_path_domain" => "rp.#{host}",
               "route_domain" => "routes.#{host}", "track_domain" => "track.#{host}", "helo_hostname" => host },
    "rails" => { "secret_key" => SecureRandom.hex(64) }
  }
  save("runtime/config/postal.yml", config.to_yaml)
  save(".env", local ? "# Loopback only\n" : "WEB_BIND=0.0.0.0:443\nINBOUND_BIND=0.0.0.0:25\nSUBMISSION_BIND=0.0.0.0:465\n", 0)
end
save("runtime/config/smtp.cert", chain)
save("runtime/config/smtp.key", key.to_pem)
save("runtime/edge/server.pem", chain.rstrip + "\n" + key.to_pem, 99)
puts renew ? "Certificate replaced. Restart smtp and edge." : "Ready for docker compose up -d"
