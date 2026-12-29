import http from 'node:http'
import {readFile} from 'node:fs/promises'
import {openSite} from '@site-kit/content'
import {connectIdentity} from '../identity.js'
import {createApp} from '../app.js'
import {expandContentConfig} from '../content-config.js'

if (process.env.WORKLANE_DEMO !== '1') throw new Error('Set WORKLANE_DEMO=1 to run this disposable demo server. It has no real authentication.')
const port = Number(process.env.DEMO_PORT || 3019)
const origin = `http://localhost:${port}`
const instance = 'd'.repeat(64)

const people = {
  olivia: ['Administrator', 'Operator account: reviews IDs, moderates members, and can view the site as any member.'],
  alice: ['Alice Mercer', 'Runs a small bakery and often hires help.'],
  bob: ['Bob Ionescu', 'Freelance full-stack developer looking for contracts.'],
  dana: ['Dana Popa', 'Homeowner planning a renovation.'],
  greenthumb: ['Green Thumb Gardens', 'Small landscaping business.'],
  carlos: ['Carlos Pipes & Heating', 'Licensed plumber, 12 years experience.'],
  sparky: ['Sparky Electrical', 'Certified electrician.']
}
const events = [{seq: 1, kind: 'operator', uid: 'olivia'}, ...Object.entries(people).slice(1).map(([uid, [name, bio]], index) =>
  ({seq: index + 2, kind: 'approved', uid, payload: {name, profile: {fields: {headline: bio, location: 'Bucharest', bio}}}}))]

const cookieActor = cookie => cookie?.match(/actor=(\w+)/)?.[1]
const operatorPassword = process.env.DEMO_OPERATOR_PASSWORD || 'operator'
const operatorHandles = ['operator', 'olivia']
const reject = message => Object.assign(new Error(message), {status: 400})
const cookieFor = uid => `actor=${uid}; Path=/; HttpOnly; SameSite=Lax`
const call = async input => {
  if (input.op === 'info') return {instance, setup: false, mailEnabled: false}
  if (input.op === 'sync') return {event: events.find(event => event.seq > input.ack)}
  const uid = cookieActor(input.cookie)
  if (input.action === 'logout') return {session: null, data: {}, changed: false, setCookie: 'actor=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'}
  if (input.op === 'account' && input.action === 'options') {
    if (!operatorHandles.includes(String(input.body.handle).toLowerCase())) throw reject('Demo only: sign in as the operator here, or pick a member on the /demo page.')
    return {data: {passwordLogin: true}, changed: false}
  }
  if (input.op === 'account' && input.action === 'finish') {
    if (!operatorHandles.includes(String(input.body.handle).toLowerCase()) || input.body.password !== operatorPassword) throw reject('Wrong handle or password.')
    return {data: {}, changed: false, setCookie: cookieFor('olivia')}
  }
  return {session: uid in people ? {uid, operator: uid === 'olivia'} : null, data: {}, changed: false}
}

const config = expandContentConfig(JSON.parse(await readFile(new URL('../content.json', import.meta.url), 'utf8')))
config.storage.file = ':memory:'
const content = await openSite(config, {env: {}})
const identity = await connectIdentity(content, {origin, siteId: 'worklane-demo', call})
const app = createApp({content, identity, origin})

const landing = bad => `<!doctype html><meta charset="utf-8"><title>Worklane demo</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px system-ui;max-width:780px;margin:2rem auto;padding:0 1rem;color:#1f2a24}a.p{display:block;padding:.8rem 1rem;margin:.5rem 0;border:1px solid #ccc;border-radius:10px;text-decoration:none;color:inherit}a.p:hover{background:#eef3ec}small{color:#555}code{background:#eee;padding:0 .3rem}form{padding:.8rem 1rem;margin:.5rem 0;border:1px solid #ccc;border-radius:10px}input{padding:.5rem;margin-right:.5rem}.bad{color:#a33}</style>
<h1>Worklane demo</h1><p>Demo-only sign-in: pick a member persona, or sign in as the administrator with a password. Real accounts use IdentityHub passkeys.</p>
<form method="post" action="/demo/operator"><b>Administrator</b><br><small>${people.olivia[1]}</small><br><br><label>Password <input type="password" name="password" autocomplete="current-password" required autofocus></label><button>Sign in</button>${bad ? '<p class="bad" role="alert">Wrong password.</p>' : ''}<br><small>Default password is <code>operator</code>; set DEMO_OPERATOR_PASSWORD to change it.</small></form>
${Object.entries(people).filter(([uid]) => uid !== 'olivia').map(([uid, [name, bio]]) => `<a class="p" href="/demo/login?as=${uid}"><b>${name}</b><br><small>${bio}</small></a>`).join('')}
<p><a href="/demo/login?as=">Continue as visitor (signed out)</a></p>
<h2>Flows to try</h2><ol>
<li><b>Seeker:</b> sign in as Bob → Find work → search “react” or filter by type → open a listing → send a message → check Messages.</li>
<li><b>Poster:</b> sign in as Alice → My listings → read Bob's message and reply → Edit or Close a listing → + Post or advertise.</li>
<li><b>Customer:</b> sign in as Dana → Hire a service → search “plumbing” or “garden” → Request a quote.</li>
<li><b>Provider:</b> sign in as Carlos or Green Thumb → My listings → answer quote requests → advertise a new service.</li>
<li><b>Administrator:</b> sign in as Administrator → click your name → <i>View as a member</i> → pick anyone to test their flows. A banner shows who you are acting as; press Stop to return.</li></ol>`

const server = http.createServer((req, res) => {
  const url = new URL(req.url, origin)
  if (req.method === 'GET' && url.pathname === '/demo') { res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}); return res.end(landing(url.searchParams.has('bad'))) }
  if (req.method === 'POST' && url.pathname === '/demo/operator') {
    let body = ''
    req.on('data', chunk => { if (body.length < 1024) body += chunk })
    req.on('end', () => {
      const ok = new URLSearchParams(body).get('password') === operatorPassword
      res.writeHead(302, {Location: ok ? '/' : '/demo?bad', ...(ok && {'Set-Cookie': 'actor=olivia; Path=/; HttpOnly; SameSite=Lax'})})
      res.end()
    })
    return
  }
  if (req.method === 'GET' && url.pathname === '/demo/login') {
    const uid = url.searchParams.get('as')
    res.writeHead(302, {Location: '/', 'Set-Cookie': uid in people && uid !== 'olivia' ? `actor=${uid}; Path=/; HttpOnly; SameSite=Lax` : 'actor=; Path=/; Max-Age=0'})
    return res.end()
  }
  app.emit('request', req, res)
})
await new Promise(resolve => server.listen(port, process.env.DEMO_BIND || '127.0.0.1', resolve))

function api(path, actor, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port, path, method: body ? 'POST' : 'GET',
      headers: {Host: `localhost:${port}`, Cookie: `actor=${actor}`, ...(body ? {Origin: origin, 'Content-Type': 'application/json'} : {})}}, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const data = JSON.parse(Buffer.concat(chunks) || '{}')
        res.statusCode >= 400 ? reject(new Error(`${path}: ${data.error || res.statusCode}`)) : resolve(data)
      })
    })
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}

const work = (uid, type, title, company, category, location, workplace, description, pay, extra = {}) =>
  ({uid, type, fields: {title, company, category, location, workplace, description, currency: 'EUR', payPeriod: 'Fixed', ...pay, ...extra}})
const pay = (payMin, payMax, payPeriod = 'Fixed') => ({payMin, payMax, payPeriod})
const service = (uid, title, company, providerType, category, location, workplace, description, rate, extra = {}) =>
  ({uid, type: 'service', fields: {title, company, providerType, category, location, workplace, description, currency: 'EUR', payPeriod: 'Hourly', ...rate, ...extra}})

const listings = [
  work('alice', 'task', 'Deliver 40 cupcake boxes across town', 'Mercer Bakery', 'Hospitality', 'Bucharest', 'On-site', 'Saturday morning delivery run. Own car required. Boxes are packed and labelled.', pay(60, 80), {duration: '3 hours', skills: 'Driving, Punctuality'}),
  work('alice', 'task', 'Translate a menu from Romanian to English', 'Mercer Bakery', 'Writing & translation', 'Remote', 'Remote', 'About 600 words. Food terminology experience is a plus.', pay(40, 70), {skills: 'Translation, Hospitality'}),
  work('dana', 'task', 'Assemble flat-pack wardrobe and shelves', 'Dana Popa', 'Home & trades', 'Cluj-Napoca', 'On-site', 'Two wardrobes and three shelves. Tools can be provided.', pay(15, 25, 'Hourly'), {duration: 'Half a day', skills: 'Assembly, Handyman'}),
  work('dana', 'task', 'Photograph a 2-bedroom apartment for listing', 'Dana Popa', 'Design & creative', 'Cluj-Napoca', 'On-site', 'Need 25 edited photos within 48 hours.', pay(80, 120), {skills: 'Photography, Editing'}),
  work('alice', 'task', 'Help moving a small office', 'Mercer Bakery', 'Business & admin', 'Bucharest', 'On-site', 'Carrying boxes and furniture, two helpers needed.', pay(12, 18, 'Hourly'), {duration: '1 day'}),
  work('alice', 'small_contract', 'Build a bakery ordering landing page', 'Mercer Bakery', 'Technology', 'Remote', 'Remote', 'Static site with an order form, mobile friendly, delivered in two weeks.', pay(600, 1200), {duration: '2 weeks', skills: 'HTML, CSS, JavaScript', deadline: '2027-03-31'}),
  work('dana', 'small_contract', 'Logo and brand kit for a home-staging service', 'Popa Staging', 'Design & creative', 'Remote', 'Remote', 'Logo, colour palette and social media templates.', pay(400, 900), {duration: '3 weeks', skills: 'Branding, Illustration'}),
  work('alice', 'small_contract', 'Write 12 blog posts about baking', 'Mercer Bakery', 'Writing & translation', 'Remote', 'Remote', 'Friendly 600-word posts with light SEO. Recipes supplied.', pay(500, 800), {duration: '1 month', skills: 'Copywriting, SEO'}),
  work('bob', 'small_contract', 'Spreadsheet automation for a small shop', 'Ionescu Digital', 'Business & admin', 'Remote', 'Remote', 'Automate monthly inventory reports from CSV exports.', pay(300, 600), {skills: 'Excel, Python'}),
  work('alice', 'medium_contract', 'Mobile app for loyalty cards (React Native)', 'Mercer Bakery', 'Technology', 'Remote', 'Remote', 'Build an iOS/Android loyalty app with QR stamps. Design provided.', pay(6000, 9000), {duration: '3 months', skills: 'React Native, TypeScript, React', deadline: '2027-02-28'}),
  work('dana', 'medium_contract', 'Marketing campaign for a new rental brand', 'Popa Staging', 'Marketing', 'Hybrid', 'Hybrid', 'Plan and run a two-month local campaign with a measurable lead goal.', pay(2500, 4000), {duration: '2 months', skills: 'Social media, Ads'}),
  work('bob', 'medium_contract', 'Bookkeeping clean-up for the financial year', 'Ionescu Digital', 'Business & admin', 'Remote', 'Remote', 'Reconcile twelve months of transactions and prepare statements.', pay(2000, 3000), {duration: '6 weeks', skills: 'Accounting'}),
  work('alice', 'large_contract', 'E-commerce platform for a regional bakery chain', 'Mercer Bakery', 'Technology', 'Remote', 'Remote', 'Online ordering, payments and delivery slots for 8 shops. Phased delivery with milestones.', pay(30000, 45000), {duration: '6 months', skills: 'Node.js, React, PostgreSQL, Stripe'}),
  work('dana', 'large_contract', 'Renovation project management for 12-unit building', 'Popa Staging', 'Home & trades', 'Cluj-Napoca', 'On-site', 'Coordinate trades, budget and timeline for a full refurbishment.', pay(25000, 40000), {duration: '8 months', skills: 'Project management, Construction'}),
  work('alice', 'full_time', 'Pastry chef', 'Mercer Bakery', 'Hospitality', 'Bucharest', 'On-site', 'Lead the morning production shift. 3+ years in a professional kitchen.', pay(2800, 3600, 'Monthly'), {skills: 'Baking, Pastry'}),
  work('bob', 'full_time', 'Junior web developer', 'Ionescu Digital', 'Technology', 'Remote', 'Remote', 'Join a two-person studio building websites and automation for local businesses.', pay(2200, 3000, 'Monthly'), {skills: 'JavaScript, React, SQL', deadline: '2027-01-31'}),
  work('dana', 'full_time', 'Operations coordinator', 'Popa Staging', 'Business & admin', 'Cluj-Napoca', 'Hybrid', 'Schedule crews, order materials, keep clients informed.', pay(2400, 3100, 'Monthly'), {skills: 'Organisation, Communication'}),
  work('alice', 'part_time', 'Weekend counter assistant', 'Mercer Bakery', 'Hospitality', 'Bucharest', 'On-site', 'Saturdays and Sundays, 8:00-14:00. Friendly and reliable.', pay(10, 13, 'Hourly'), {duration: 'Ongoing'}),
  work('bob', 'part_time', 'Evening tutor for programming beginners', 'Ionescu Digital', 'Care & community', 'Remote', 'Remote', 'Two evenings per week teaching JavaScript basics online.', pay(20, 30, 'Hourly'), {skills: 'Teaching, JavaScript'}),
  work('dana', 'part_time', 'Social media manager (15 h/week)', 'Popa Staging', 'Marketing', 'Remote', 'Remote', 'Plan and post content, reply to comments, report monthly.', pay(900, 1200, 'Monthly'), {skills: 'Social media, Canva'}),
  work('alice', 'temporary', 'Holiday season baker (Nov-Jan)', 'Mercer Bakery', 'Hospitality', 'Bucharest', 'On-site', 'Seasonal production support during the busiest months.', pay(12, 16, 'Hourly'), {duration: '3 months'}),
  work('dana', 'temporary', 'Parental leave cover: office assistant', 'Popa Staging', 'Business & admin', 'Cluj-Napoca', 'On-site', 'Nine-month cover role with a handover period.', pay(1800, 2200, 'Monthly'), {duration: '9 months'}),
  work('bob', 'internship', 'Software engineering internship', 'Ionescu Digital', 'Technology', 'Remote', 'Remote', 'Paid 3-month internship with mentoring and real client projects.', pay(500, 700, 'Monthly'), {duration: '3 months', skills: 'JavaScript, Git'}),
  work('alice', 'internship', 'Marketing internship', 'Mercer Bakery', 'Marketing', 'Bucharest', 'Hybrid', 'Help run social media and local events. Great for students.', pay(400, 600, 'Monthly'), {duration: '4 months'}),

  service('greenthumb', 'Garden design, lawn care and hedge trimming', 'Green Thumb Gardens', 'Small business', 'Garden & landscaping', 'Bucharest and Ilfov', "At customer's location", 'Seasonal maintenance, new lawns, planting schemes and irrigation. Free site visits within 20 km.', {payMin: 25, payMax: 45}, {skills: 'Lawn care, Hedges, Irrigation, Planting', credentials: 'Insured, certified arborist on staff', yearsExperience: 9, duration: 'Booking 1-2 weeks ahead'}),
  service('greenthumb', 'Tree surgery and garden clearance', 'Green Thumb Gardens', 'Small business', 'Garden & landscaping', 'Bucharest and Ilfov', "At customer's location", 'Safe tree removal, pruning, stump grinding and green waste disposal.', {}, {payPeriod: 'Quote on request', skills: 'Tree surgery, Clearance', credentials: 'Insured', yearsExperience: 9}),
  service('carlos', 'Emergency plumbing and boiler repair', 'Carlos Pipes & Heating', 'Individual', 'Plumbing', 'Cluj-Napoca', "At customer's location", 'Burst pipes, leaks, blocked drains, boiler servicing. Same-day call-outs.', {payMin: 40, payMax: 70}, {skills: 'Leaks, Boilers, Drains', credentials: 'Licensed gas installer, fully insured', yearsExperience: 12, duration: 'Same day, 7 days a week'}),
  service('carlos', 'Bathroom fitting and tiling', 'Carlos Pipes & Heating', 'Individual', 'Plumbing', 'Cluj-Napoca', "At customer's location", 'Complete bathroom refits including plumbing, tiling and fixtures.', {payMin: 1800, payMax: 4500}, {payPeriod: 'Fixed', skills: 'Bathrooms, Tiling', credentials: 'Licensed, insured', yearsExperience: 12}),
  service('sparky', 'Rewiring, fuse boards and electrical safety checks', 'Sparky Electrical', 'Small business', 'Electrical', 'Bucharest', "At customer's location", 'Full and partial rewires, consumer unit upgrades, EV charger installation, safety certificates.', {payMin: 35, payMax: 60}, {skills: 'Rewiring, EV chargers, Inspections', credentials: 'Certified electrician, insured', yearsExperience: 15}),
  service('greenthumb', 'Landscaping and patio construction', 'Green Thumb Gardens', 'Small business', 'Home renovation', 'Bucharest and Ilfov', "At customer's location", 'Patios, decking, fences and retaining walls from design to finish.', {payMin: 900, payMax: 6000}, {payPeriod: 'Fixed', skills: 'Patios, Decking, Fences', yearsExperience: 9}),
  service('sparky', 'Kitchen renovation: electrics and lighting', 'Sparky Electrical', 'Small business', 'Home renovation', 'Bucharest', "At customer's location", 'Planning and installing kitchen circuits, spotlights and appliance supplies as part of a renovation.', {}, {payPeriod: 'Quote on request', skills: 'Kitchens, Lighting', credentials: 'Certified, insured'}),
  service('bob', 'Website and small-business IT support', 'Ionescu Digital', 'Individual', 'Other services', 'Remote', 'Remote', 'Websites, email setup, backups and fixing slow computers for small businesses.', {payMin: 30, payMax: 50}, {skills: 'Websites, IT support', yearsExperience: 6}),
  service('alice', 'Cakes for weddings and events', 'Mercer Bakery', 'Small business', 'Other services', 'Bucharest', 'At my premises', 'Custom cakes and dessert tables for 20-200 guests. Tastings available.', {payMin: 120, payMax: 900}, {payPeriod: 'Fixed', skills: 'Cakes, Catering', duration: 'Order 3 weeks ahead'}),
  service('dana', 'Home staging and interior decorating', 'Popa Staging', 'Small business', 'Painting & decorating', 'Cluj-Napoca', "At customer's location", 'Prepare homes for sale or rent: declutter, paint touch-ups, furniture styling.', {payMin: 300, payMax: 1500}, {payPeriod: 'Fixed', skills: 'Staging, Painting', yearsExperience: 4}),
  service('carlos', 'House cleaning after renovation', 'Carlos Pipes & Heating', 'Individual', 'Cleaning', 'Cluj-Napoca', "At customer's location", 'Dust, debris and deep cleaning after building work.', {payMin: 15, payMax: 25}, {skills: 'Deep cleaning', yearsExperience: 3}),
  service('bob', 'Maths and programming lessons', 'Ionescu Digital', 'Individual', 'Lessons & tutoring', 'Remote', 'Remote', 'One-to-one lessons for school students and career changers.', {payMin: 20, payMax: 35}, {skills: 'Maths, Python, JavaScript', yearsExperience: 6}),
  service('sparky', 'Appliance installation and repair', 'Sparky Electrical', 'Small business', 'Appliance repair', 'Bucharest', "At customer's location", 'Washing machines, ovens, dishwashers: install, diagnose, repair.', {payMin: 25, payMax: 50}, {payPeriod: 'Per visit', skills: 'Appliances', yearsExperience: 15})
]

const ids = {}
for (const listing of listings) {
  const {id} = await api('/api/jobs', listing.uid, {type: listing.type, fields: listing.fields})
  ;(ids[listing.uid] ||= []).push({id, title: listing.fields.title})
}
const find = (uid, text) => ids[uid].find(item => item.title.includes(text)).id
const chat = async (listing, from, owner, lines) => {
  const {thread} = await api('/api/messages', from, {posting: listing, text: lines[0]})
  for (const [index, text] of lines.slice(1).entries()) await api('/api/messages', index % 2 === 0 ? owner : from, {thread, text})
}
await chat(find('alice', 'loyalty cards'), 'bob', 'alice', ['Hi Alice, I have shipped three React Native apps. Could we talk about timeline?', 'Thanks Bob! Can you start in February?', 'Yes, February works. I can send a fixed-price proposal tomorrow.'])
await chat(find('bob', 'Junior'), 'dana', 'bob', ['Hello, is the junior developer role open to part-time schedules?'])
await chat(find('carlos', 'Emergency plumbing'), 'dana', 'carlos', ['Hi Carlos, my kitchen tap is leaking badly. Can you come tomorrow morning?', 'Hi Dana. Yes, 9:00 works. Please send the address and a photo of the leak.'])
await chat(find('greenthumb', 'Garden design'), 'dana', 'greenthumb', ['Hello! I would like a quote to lay a small lawn and trim two hedges.'])
await chat(find('alice', 'Pastry chef'), 'bob', 'alice', ['Hi, my sister is an experienced pastry chef and would like to apply. How should she contact you?'])
await chat(find('sparky', 'Rewiring'), 'alice', 'sparky', ['Hi, we need a safety inspection for the bakery before our insurance renewal. What is your availability?', 'Hello Alice, I can do it next Tuesday afternoon. The report is ready the same day.'])

console.log(`Worklane demo ready at ${origin}/demo with ${listings.length} listings`)
async function close() {
  server.closeIdleConnections()
  await new Promise(resolve => server.close(resolve))
  await content.close()
  process.exit(0)
}
process.on('SIGINT', close)
process.on('SIGTERM', close)
