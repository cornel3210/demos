export const venues = [
  ['Lilia', 'Williamsburg', '567 Union Ave', 40.7175, -73.9524, 0, 0],
  ['Brooklyn Steel', 'East Williamsburg', '319 Frost St', 40.7195, -73.9388, 1, 7],
  ['The Met', 'Upper East Side', '1000 Fifth Ave', 40.7794, -73.9631, 2, 16],
  ['Barclays Center', 'Prospect Heights', '620 Atlantic Ave', 40.6826, -73.9754, 3, 9],
  ['The Skylark', 'Midtown', '200 W 39th St', 40.7541, -73.9881, 4, 18],
  ['Brooklyn Bridge Park', 'DUMBO', '2 Old Fulton St', 40.7022, -73.9947, 3, 5],
  ['Radio City Music Hall', 'Midtown', '1260 Sixth Ave', 40.76, -73.9799, 1, 21],
  ['Roberta’s', 'Bushwick', '261 Moore St', 40.705, -73.934, 0, 6],
  ['Broadway Theatre', 'Midtown', '1681 Broadway', 40.7633, -73.9831, 2, 27],
  ['USTA Billie Jean King Center', 'Flushing', 'Flushing Meadows Corona Park', 40.7498, -73.847, 3, 3],
  ['City Winery', 'Chelsea', '25 Eleventh Ave', 40.7426, -74.0103, 4, 23],
  ['The River Café', 'DUMBO', '1 Water St', 40.7037, -73.9948, 0, 12],
  ['Eataly Flatiron', 'Flatiron', '200 Fifth Ave', 40.742, -73.989, 0, 10],
  ['Dante', 'Greenwich Village', '79-81 MacDougal St', 40.727, -74.002, 4, 4],
  ['Via Carota', 'West Village', '51 Grove St', 40.733, -74.003, 0, 19],
  ['Gramercy Tavern', 'Flatiron', '42 E 20th St', 40.7385, -73.9883, 0, 28],
]
export const day = 86400000
export function nyDate(t) {
  return new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
}
export function nyTime(date, time) {
  const utc = Date.parse(`${date}T${time}:00Z`)
  const clock = (t) =>
    new Date(t).toLocaleTimeString('en-GB', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
    })
  if (!Number.isFinite(utc)) return NaN
  return [utc + 4 * 3600000, utc + 5 * 3600000].find((t) => nyDate(t) === date && clock(t) === time)
}
export const examples = [
  ['Pasta night at Lilia', '19:30', 'What’s your go-to pasta order?', 0, 'Sophie', 28, 30],
  ['The Marías live', '20:00', 'Which song do you hope they play?', 2, 'James', 31, 31],
  ['Date night at The Met', '18:00', 'Which gallery should we visit first?', 1, 'Olivia', 29, 38],
  ['Nets vs. Knicks', '19:30', 'Who are you rooting for?', 2, 'Marcus', 32, 37],
  ['Rooftop cocktails', '20:30', 'What’s your signature drink?', 0, 'Maya', 27, 34],
  ['Sunset photo walk', '17:00', 'What do you love photographing?', 1, 'Alex', 30, 33],
  ['An evening with Hozier', '20:00', 'What was your first concert?', 0, 'Ella', 30, 41],
  ['Pizza for two', '19:00', 'What topping is non-negotiable?', 1, 'Noah', 29, 40],
  ['A night on Broadway', '19:30', 'Favorite musical?', 2, 'Anna', 33, 36],
  ['Tennis in Queens', '13:00', 'Singles or doubles?', 1, 'James', 31, 31],
  ['Wine tasting on the Hudson', '18:00', 'Red, white or rosé?', 0, 'Maya', 27, 34],
  ['Dinner by the river', '19:00', 'What makes a great dinner date?', 1, 'Marcus', 32, 37],
]
