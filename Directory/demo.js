import sharp from 'sharp'
import {subject} from './members.js'

const owners=[
  ['demo-owner-1','Dr. Maria Ionescu'],['demo-owner-2','Dr. Andrei Pop'],['demo-owner-3','Elena Radu'],
  ['demo-owner-4','Victor Marin'],['demo-owner-5','Dr. Ana Dumitru'],['demo-owner-6','Cristian Stan']
]
const users=[
  ['demo-user-1','Alex'],['demo-user-2','Bianca'],['demo-user-3','Cosmin'],['demo-user-4','Diana'],['demo-user-5','Emil'],['demo-user-6','Flavia']
]
const colors={Dentist:'#2a9d8f',Veterinarian:'#e9a23b',Lawyer:'#3b5998',Doctor:'#c0392b',Accountant:'#6c5ce7',Physiotherapist:'#16a085'}

const listings=[
  [0,'Smile Dental Clinic','Dentist','Bucharest','Str. Victoriei 12','+40 21 555 0101','https://example.com/smile','Mon–Fri 08:00–18:00','Family dentistry, implants and whitening since 1999.'],
  [0,'Bright Teeth Studio','Dentist','Cluj-Napoca','Str. Memorandumului 4','+40 264 555 0102','https://example.com/bright','Mon–Sat 09:00–19:00','Orthodontics and cosmetic dentistry.'],
  [1,'Happy Paws Veterinary','Veterinarian','Bucharest','Bd. Unirii 55','+40 21 555 0103','https://example.com/paws','Daily 08:00–20:00','Vaccinations, surgery and 24/7 emergency care for pets.'],
  [1,'Green Valley Vet','Veterinarian','Brasov','Str. Lunga 101','+40 268 555 0104','https://example.com/valley','Mon–Fri 09:00–17:00','Large and small animal clinic.'],
  [2,'Radu & Partners Law','Lawyer','Bucharest','Calea Dorobantilor 30','+40 21 555 0105','https://example.com/radu','Mon–Fri 09:00–17:30','Corporate, real estate and family law.'],
  [3,'Marin Legal Advice','Lawyer','Timisoara','Piata Victoriei 2','+40 256 555 0106','https://example.com/marin','Mon–Fri 10:00–16:00','Employment law and dispute resolution.'],
  [4,'Dumitru Family Medicine','Doctor','Iasi','Str. Palat 7','+40 232 555 0107','https://example.com/dumitru','Mon–Fri 08:00–15:00','General practice and preventive care.'],
  [5,'Stan Accounting Services','Accountant','Bucharest','Str. Buzesti 9','+40 21 555 0108','https://example.com/stan','Mon–Fri 09:00–17:00','Bookkeeping, payroll and tax filing for small businesses.'],
  [4,'MoveWell Physio','Physiotherapist','Cluj-Napoca','Str. Observatorului 20','+40 264 555 0109','https://example.com/movewell','Mon–Sat 08:00–20:00','Sports injury rehab and back pain therapy.']
]

const reviews=[
  [0,0,5,'Painless treatment and very friendly staff.'],[0,1,4,'Clean clinic, a bit of waiting time.'],[0,2,5,'Fixed my crown in a single visit.'],
  [1,3,3,'Good results but pricey.'],[2,0,5,'They saved our cat on a Sunday night. Thank you!'],[2,4,5,'Caring and professional.'],
  [2,5,4,'Great vets; parking is hard.'],[4,1,4,'Clear advice and fair fees.'],[4,2,2,'Slow to return calls.'],
  [6,3,5,'Our family doctor for years.'],[7,4,5,'Made tax season painless.'],[8,5,4,'Helped my knee recover quickly.']
]
const questions=[
  [0,0,'Do you accept walk-in emergencies?','Yes, until 17:00 on weekdays — call ahead if you can.'],
  [0,1,'Is parking available nearby?','There is a free car park behind the building.'],
  [2,2,'Do you treat exotic pets such as rabbits?','Yes, we have a vet who specialises in small mammals.'],
  [4,3,'Do you offer a free first consultation?',null],
  [7,4,'Can you help register a new company?','Yes — we handle registration and the first year of bookkeeping.'],
  [8,5,'Do I need a doctor referral?',null]
]

export async function seedDemo({content,members,app}){
  if(members.account('demo-owner-1'))return false
  const person=async(uid,role,name)=>{
    await content.createProfile(subject(uid),{name})
    members.add(uid,role,name)
    return {uid,role,name}
  }
  const o=await Promise.all(owners.map(([uid,name])=>person(uid,'owner',name)))
  const u=await Promise.all(users.map(([uid,name])=>person(uid,'user',name)))
  const ids=[]
  for(const [owner,title,category,city,address,phone,website,hours,description] of listings){
    const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="${colors[category]}"/><text x="400" y="290" font-size="200" text-anchor="middle" fill="#fff" font-family="sans-serif">${title[0]}</text></svg>`
    const jpeg=await sharp(Buffer.from(svg)).jpeg().toBuffer()
    const {id}=await app.actions.publish(o[owner],{fields:{title,category,city,address,phone,website,hours,description,email:'info@example.com'},photo:'data:image/jpeg;base64,'+jpeg.toString('base64')})
    ids.push({id,owner:o[owner]})
  }
  for(const [biz,user,rating,text] of reviews)await app.actions.post(u[user],{posting:ids[biz].id,kind:'review',text,rating})
  for(const [biz,user,text,answer] of questions){
    const {id}=await app.actions.post(u[user],{posting:ids[biz].id,kind:'question',text})
    if(answer)await app.actions.reply(ids[biz].owner,{entry:id,text:answer})
  }
  const {thread}=await app.actions.message(u[0],{posting:ids[0].id,text:'Hello, do you have an appointment free on Friday?'})
  await app.actions.message(o[0],{thread,text:'Hi Alex! Yes, 10:30 is open. Shall I book it?'})
  await app.actions.message(u[1],{posting:ids[2].id,text:'My dog needs his yearly vaccine. What are your prices?'})
  return true
}
