import postal from './postal-ro.json' with { type: 'json' }
import { cityIndex, normalize, countyOf } from './public/locality.js'

export const choices = {
  body: ['SUV','Berlină','Pick-up','Coupé','Hatchback','Cabriolet','Break','Monovolum','Altele'],
  fuel: ['Benzină','Electric','Hibrid','Motorină','GPL','Altele'],
  transmission: ['Automată','Manuală']
}
export const ranges = {
  price: [1, 99999999], km: [0, 9999999], year: [1886, new Date().getFullYear()]
}
const labels = {price:'preț',km:'kilometraj',year:'an de fabricație',radius:'rază',
  body:'caroserie',fuel:'combustibil',transmission:'cutie de viteze'}

export function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), {status:400})
}

export function field(value, length=80) {
  check(typeof value === 'string' && value.trim() && value.trim().length <= length, 'Verifică datele obligatorii și lungimea textului.')
  return value.trim()
}

export function email(value) {
  const address = field(value,254).toLowerCase()
  check(/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/.test(address), 'Introdu o adresă de e-mail validă.')
  return address
}

export function location(zip) {
  check(typeof zip==='string' && /^\d{6}$/.test(zip) && postal[zip], 'Introdu un cod poștal românesc valid, de 6 cifre.')
  return postal[zip][0]
}

export const cities = [...new Set(Object.values(postal).map(place=>place[0]))].sort(new Intl.Collator('ro').compare)
let cityNames = cityIndex(cities)
export const countyNames = new Map(cities.map(city=>[normalize(countyOf(city)),countyOf(city)]))
export function addPlace({city,zip,lat,lon}) {
  check(typeof zip==='string' && /^\d{6}$/.test(zip) && !postal[zip],'Introdu un cod poștal nou, de 6 cifre.')
  check(lat>=43 && lat<=49 && lon>=20 && lon<=30,'Introdu coordonate din România.')
  postal[zip] = [city,lat,lon]
  cities.push(city)
  cityNames = cityIndex(cities)
  countyNames.set(normalize(countyOf(city)),countyOf(city))
}
export function cityName(value) {
  const city = cityNames.get(normalize(field(value,120)))
  check(city,'Alege localitatea din listă, de exemplu Cluj-Napoca, Cluj.')
  return city
}

function distanceKm(from,to) {
  const [,lat1,lon1] = postal[from]
  const [,lat2,lon2] = postal[to]
  const rad = Math.PI/180
  const a = Math.sin((lat2-lat1)*rad/2)**2 +
    Math.cos(lat1*rad)*Math.cos(lat2*rad)*Math.sin((lon2-lon1)*rad/2)**2
  return 12742*Math.asin(Math.sqrt(a))
}

function specs(input, optional, fields) {
  const result = {}
  for (const [key, options] of Object.entries(choices)) {
    const config = fields?.find(f=>f.key===key)
    if (config?.enabled===false || ((optional || config?.required===false) && !input[key])) continue
    check(options.includes(input[key]), `Alege o opțiune validă pentru ${labels[key]}.`)
    result[key] = input[key]
  }
  return result
}

function number(value, min, max, key) {
  check(/^\d+$/.test(value) && +value >= min && +value <= max, `Introdu o valoare între ${min} și ${max} pentru ${labels[key]}.`)
  return +value
}

export function listing(input,fields) {
  const zip = input.zip
  const car = {...specs(input,false,fields), zip, city:location(zip), make:field(input.make,40),
    model:field(input.model,60), contact:email(input.contact)}
  const description = fields?.find(f=>f.key==='description')
  if (description?.enabled!==false && (description?.required!==false || input.description)) car.description=field(input.description,2000)
  for (const [key,[min,max]] of Object.entries(ranges)) car[key] = number(input[key],min,max,key)
  return car
}

export function filters(input, sectors=[]) {
  const f = specs(input,true)
  if (input.county) {
    f.county = countyNames.get(normalize(field(input.county,80)))
    check(f.county,'Județ necunoscut.')
  }
  if (input.city) {
    f.city = cityName(input.city)
    check(!f.county || countyOf(f.city)===f.county,'Localitatea nu aparține județului selectat.')
  }
  if (input.sectorId) {
    check(sectors.some(s=>s.city===f.city && s.id===Number(input.sectorId)), 'Alege un sector din localitatea selectată.')
    f.sectorId = Number(input.sectorId)
  }
  if (input.q?.trim()) f.q = field(input.q,100)
  if (input.zip) {
    f.zip = input.zip
    location(f.zip)
    f.radius = number(input.radius || 50,1,3000,'radius')
  }
  for (const [key,[min,max]] of Object.entries(ranges)) {
    for (const side of ['Min','Max']) {
      const val = input[key+side]
      if (val !== '' && val != null) f[key+side] = number(val,optionalMin(key,min),max,key)
    }
    check(!(f[key+'Min'] > f[key+'Max']), `Valoarea minimă pentru ${labels[key]} nu poate depăși valoarea maximă.`)
  }
  return f
}

function optionalMin(key,min) {
  return key === 'price' ? 0 : min
}

export function matches(car,f) {
  const title = `${car.year} ${car.make} ${car.model}`.toLowerCase()
  return (!f.q || f.q.toLowerCase().split(/\s+/).every(word => title.includes(word)))
    && (!f.county || countyOf(car.city)===f.county)
    && (!f.city || car.city===f.city)
    && (!f.sectorId || car.sectorId===f.sectorId)
    && Object.keys(choices).every(key => !f[key] || car[key] === f[key])
    && Object.keys(ranges).every(key => !(car[key] < f[key+'Min'] || car[key] > f[key+'Max']))
    && (!f.zip || distanceKm(f.zip,car.zip) <= f.radius)
}

export function results(cars,f) {
  return cars.filter(c => matches(c,f)).map(c => f.zip ? {...c,distance:Math.round(distanceKm(f.zip,c.zip))} : c)
}

const examples = [
  [1,2019,'BMW','M3',199900,61800,'010011','Berlină'],
  [3,2020,'Jeep','Grand Cherokee',139500,83900,'400001','SUV'],
  [8,2021,'Chevrolet','Camaro',159900,39900,'500002','Coupé'],
  [2,2022,'Tesla','Model Y',149900,50200,'030011','SUV','Electric'],
  [5,2020,'Mercedes-Benz','AMG GT',419900,30900,'300001','Coupé'],
  [4,2017,'Fiat','500',34500,105100,'700001','Hatchback','Benzină','Manuală'],
  [0,2021,'Porsche','Panamera',299900,66300,'900003','Berlină'],
  [6,2018,'Ford','Mustang',119000,123100,'550003','Coupé','Benzină','Manuală'],
  [14,2020,'Hyundai','Accent',53500,72400,'410001','Berlină'],
  [9,2020,'McLaren','720S',1075000,14800,'060011','Coupé'],
  [13,2015,'Lamborghini','Aventador',1545000,25800,'100001','Cabriolet'],
  [15,2025,'Tesla','Roadster Concept',1000000,190,'200008','Coupé','Electric']
]
export const samples = examples.map(([photo,year,make,model,price,km,zip,body,fuel='Benzină',transmission='Automată'],i) =>
  ({id:-i-1, photo:`/cars/${photo}.jpg`,year,make,model,price,km,zip,city:location(zip),body,fuel,transmission,
    description:'Anunț demonstrativ pentru Motorlane. Această mașină nu este disponibilă pentru cumpărare.'}))
