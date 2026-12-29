import type { CompleteListing, Listing } from "./types";
import { listingMarket, numberLocale, type Language } from "./market";
import { migrateLegacySample, type LegacyListing } from "./legacy-property";
import { translate } from "./translations";

export const samplePhotoSources = new Map<string, string>();
const photo = (id: string) => {
  const local = `/api/sample-media/${id}.jpg`;
  samplePhotoSources.set(local, `https://images.unsplash.com/${id}?auto=format&fit=crop&w=1400&q=85`);
  return local;
};
const exterior = [
  photo("photo-1600596542815-ffad4c1539a9"),
  photo("photo-1600607687920-4e2a09cf159d"),
  photo("photo-1600047509807-ba8f99d2cdde"),
  photo("photo-1600585154340-be6161a56a0c"),
  photo("photo-1600566753086-00f18fb6b3ea"),
  photo("photo-1512917774080-9991f1c4c750"),
  photo("photo-1600573472591-ee6b68d14c68"),
  photo("photo-1600210492486-724fe5c67fb0"),
];
const interiors = [
  photo("photo-1600210492486-724fe5c67fb0"),
  photo("photo-1600607687939-ce8a6c25118c"),
  photo("photo-1600566753190-17f0baa2a6c3"),
];

type Seed = [string, string, string, number, number, number, number, number, number, LegacyListing["type"]];
const seeds: Seed[] = [
  ["01", "2408 Willow Creek Drive", "East Austin", 685000, 3, 2, 1840, 30.264, -97.715, "House"],
  ["02", "1506 Juniper Ridge Lane", "Zilker", 925000, 4, 3, 2460, 30.251, -97.777, "House"],
  ["03", "807 Sagewood Avenue", "Mueller", 549000, 3, 2.5, 1685, 30.301, -97.702, "Townhouse"],
  ["04", "321 Barton Springs Road #402", "Bouldin Creek", 435000, 2, 2, 1120, 30.257, -97.754, "Condo"],
  ["05", "1820 Cedar Hollow Court", "Hyde Park", 779000, 3, 2, 2050, 30.313, -97.733, "House"],
  ["06", "904 Meadow View Drive", "South Lamar", 615000, 3, 2, 1750, 30.234, -97.789, "House"],
  ["07", "1202 Oak Terrace Lane", "East Austin", 495000, 2, 2, 1320, 30.279, -97.704, "Townhouse"],
  ["08", "608 West Avenue #301", "Downtown", 865000, 2, 2, 1490, 30.27, -97.751, "Condo"],
  ["09", "1704 Wildflower Street", "Brentwood", 725000, 4, 2.5, 2210, 30.336, -97.735, "House"],
  ["10", "2830 River Birch Way", "Allandale", 835000, 4, 3, 2380, 30.353, -97.755, "House"],
  ["11", "4108 Garden Court", "Windsor Park", 469000, 3, 2, 1510, 30.315, -97.686, "House"],
  ["12", "1105 Bluebird Terrace", "Travis Heights", 895000, 3, 2.5, 2140, 30.244, -97.741, "House"],
];
const rentals: Seed[] = [
  ["13", "2216 Laurel Avenue", "East Austin", 2800, 3, 2, 1620, 30.267, -97.717, "House"],
  ["14", "710 South First Street #208", "Bouldin Creek", 2150, 2, 2, 1080, 30.251, -97.754, "Condo"],
  ["15", "4310 Parkside Drive", "Mueller", 3250, 3, 2.5, 1920, 30.303, -97.705, "Townhouse"],
  ["16", "3401 Avenue H #102", "Hyde Park", 1650, 1, 1, 740, 30.301, -97.734, "Condo"],
  ["17", "1610 Spring Hollow Lane", "Zilker", 3950, 4, 3, 2260, 30.249, -97.782, "House"],
  ["18", "905 Riverside Drive #305", "Travis Heights", 1950, 2, 1, 960, 30.248, -97.738, "Condo"],
];

function make(seed: Seed, i: number, mode: Listing["mode"]): LegacyListing {
  const [id, address, neighborhood, price, beds, baths, sqft, lat, lng, type] = seed;
  return {
    id: `ha-${id}`, isSample: true, mode, price, address, neighborhood, city: "Austin, TX",
    zip: ["78702", "78704", "78723", "78704", "78751", "78704", "78702", "78701", "78757", "78757", "78723", "78704"][i % 12],
    beds, baths, sqft, type, lat, lng,
    photos: [...new Set([exterior[i % exterior.length], ...interiors])],
    description: `Make room for your next chapter in ${neighborhood}. This thoughtfully designed ${type.toLowerCase()} brings together light-filled living spaces, a welcoming kitchen, and an easy connection to the outdoors. An open layout creates space for everyday moments and getting together with friends. Enjoy a well-established Austin neighborhood with local cafés, green spaces, and everyday conveniences nearby.`,
    highlights: ["Light-filled interiors", type === "Condo" ? "Private balcony" : "Outdoor living", "Open-concept kitchen", "Dedicated parking"],
    tag: mode === "rent" ? (i % 2 === 0 ? "Pet friendly" : "Available now") : ["New listing", "Open house · Sat 1–4pm", "Price improved", "New listing"][i % 4],
    daysListed: i + 1,
    yearBuilt: 2012 + (i % 11),
    lot: type === "Condo" ? "Not applicable" : `${(0.12 + (i % 5) * .03).toFixed(2)} acres`,
    hoa: type === "House" ? null : 245 + i * 10,
    parking: type === "Condo" ? 1 : 2,
    pets: i % 3 === 0 ? "Cats & dogs welcome" : i % 3 === 1 ? "Contact manager" : "Cats welcome",
    available: mode === "rent" ? "Available now" : null,
    fees: mode === "rent" ? (i % 2 === 0 ? "$50 application fee; utilities not included. Other fees: contact manager." : null) : null,
    broker: mode === "buy" ? "HomeAtlas Demo Realty" : "HomeAtlas Demo Living",
    status: "active",
  };
}

const legacyListings = [
  ...seeds.map((s, i) => make(s, i, "buy")),
  ...rentals.map((s, i) => make(s, i + 3, "rent")),
];
const legacyRomanianListings: LegacyListing[] = legacyListings.map((listing, index) => {
  const land = [2, 6, 10].includes(index);
  const places = [
    ["Strada Zorilor 24", "Titan", "București", "032451", 44.421, 26.165],
    ["Strada Grădinii 16", "Berceni", "București", "041932", 44.382, 26.119],
    ["Drumul Livezilor, lot 7", "Voluntari", "Ilfov", "077190", 44.487, 26.168],
    ["Aleea Stejarului 8, ap. 12", "Tineretului", "București", "040341", 44.407, 26.115],
    ["Strada Luminișului 18", "Domenii", "București", "012123", 44.473, 26.064],
    ["Strada Lalelelor 9", "Bragadiru", "Ilfov", "077025", 44.371, 26.01],
    ["Drumul Câmpului, lot 12", "Mogoșoaia", "Ilfov", "077135", 44.518, 26.0],
    ["Strada Soarelui 6, ap. 3", "Drumul Taberei", "București", "061392", 44.42, 26.026],
    ["Strada Mesteacănului 17", "Pipera", "Ilfov", "077190", 44.487, 26.116],
    ["Strada Izvorului 28", "Otopeni", "Ilfov", "075100", 44.55, 26.065],
    ["Drumul Salcâmilor, lot 4", "Buftea", "Ilfov", "070000", 44.562, 25.952],
    ["Strada Dimineții 11", "Vitan", "București", "031295", 44.414, 26.137],
  ] as const;
  const [address, neighborhood, city, zip, lat, lng] = places[index % places.length];
  const area = [650, 1200, 2400][[2, 6, 10].indexOf(index)] ?? 650;
  return {
    ...listing, id: `ha-${101 + index}`, market: "ro" as const, address, neighborhood, city, zip, lat, lng,
    price: land ? [78000, 144000, 96000][[2, 6, 10].indexOf(index)] : listing.mode === "rent" ? 450 + (index - 12) * 125 : 125000 + index * 18000,
    type: land ? "Land" as const : listing.type, beds: land ? 0 : listing.beds, baths: land ? 0 : listing.baths,
    sqft: land ? 0 : Math.round(listing.sqft * 0.09290304) / 0.09290304,
    yearBuilt: land ? 0 : listing.yearBuilt, parking: land ? 0 : listing.parking, hoa: null,
    lot: land ? `${area} m²` : listing.type === "Condo" ? "Nu se aplică" : "250 m²",
    available: listing.mode === "rent" ? "Disponibilitate demonstrativă — verifică la proprietar" : null,
    fees: listing.mode === "rent" ? "Garanția, utilitățile și alte costuri trebuie confirmate cu proprietarul. Anunț demonstrativ, nu o ofertă reală." : null,
    photos: land ? ["/sample-land.svg"] : listing.photos,
    ...(land ? { landDetails: { areaSqm: area, designation: index === 10 ? "extravilan" as const : "intravilan" as const,
      use: index === 10 ? "agricultural" as const : "residential" as const, frontageM: 20,
      utilities: index === 10 ? [] : ["electricity" as const, "water" as const], access: "public-road" as const } } : {}),
    description: land ? "Teren demonstrativ fictiv în apropiere de București. Suprafața, accesul, utilitățile și regimul urbanistic sunt ilustrative și trebuie verificate independent înaintea oricărei tranzacții."
      : "Proprietate demonstrativă fictivă în zona București, cu interior luminos și facilități în apropiere. Adresa, prețul, disponibilitatea și fotografiile sunt ilustrative, nu reprezintă o ofertă reală.",
    highlights: land ? ["Acces la drum", "Limite ilustrative"] : ["Interior luminos", "Facilități în apropiere"],
    broker: "Atlas Imobiliar Demo", tag: "Sample property",
  };
});
export const listings: CompleteListing[] = legacyListings.map(migrateLegacySample);
export const romanianListings: CompleteListing[] = legacyRomanianListings.map(migrateLegacySample);
export const allSampleListings = [...listings, ...romanianListings];
export const neighborhoods = [...new Set(listings.map(l => l.neighborhood))];
export const localSamplePhoto = (url: string) => {
  for (const [local, original] of samplePhotoSources) if (url === original) return local;
  return url;
};
export const isIllustrativePhoto = (url: string) => url === "/sample-land.svg" || samplePhotoSources.has(localSamplePhoto(url));
export const findListing = (id: string) => allSampleListings.find(l => l.id === id && l.status === "active");
export function priceLabel(listing: Pick<Listing, "price" | "mode" | "market">, language: Language = "en") {
  if (listing.price === null) return translate("Price not provided", language);
  const amount = listing.price.toLocaleString(numberLocale(language));
  return `${listingMarket(listing) === "ro" ? `${amount} €` : `$${amount}`}${listing.mode === "rent" ? language === "ro" ? "/lună" : "/mo" : ""}`;
}
