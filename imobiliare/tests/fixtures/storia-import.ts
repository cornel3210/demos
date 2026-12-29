export const storiaSearch = "https://www.storia.ro/ro/rezultate/vanzare/casa/ilfov/voluntari?priceMax=500000";
export const storiaPhoto = "https://ireland.apollo.olxcdn.com/v1/files/synthetic-photo/image;s=1024x768;q=80";
export const storiaListing = (id: string) => `https://www.storia.ro/ro/oferta/synthetic-property-ID${id}`;
export function storiaResults(urls: string[], next?: string) {
  return `<html><head><title>Storia search results</title><link rel="canonical" href="${storiaSearch.split("?")[0]}"></head>
    <body><main>${urls.map(url => `<article data-cy="search.listing.organic"><a href="${url}">Property</a><a href="${url}">Photos</a></article>`).join("")}
    ${next ? `<a aria-label="Go to next Page" href="${next.replaceAll("&", "&amp;")}"></a>` : ""}</main></body></html>`;
}
export function storiaProperty(url: string, complete = true, images = [storiaPhoto]) {
  const entity = {
    "@type": ["Product", "House"], url, description: "DO_NOT_COPY_MARKETING",
    offers: { price: 250000, priceCurrency: "EUR", priceSpecification: { price: 2083, unitCode: "MTK" } },
    numberOfRooms: 4, numberOfBathroomsTotal: 2,
    ...(complete ? {
      address: { streetAddress: "Strada Testului 12", addressLocality: "Voluntari", addressRegion: "Ilfov", postalCode: "077190" },
      geo: { latitude: 44.48, longitude: 26.14 },
    } : {}),
    additionalProperty: [{ name: "Suprafata teren", value: "600 mp" }],
  };
  const ad = {
    slug: new URL(url).pathname.split("/").at(-1), url, adCategory: { name: "HOUSE", type: "SELL" },
    attributes: { m: "120", rooms_num: "4", build_year: "2020" },
    characteristics: [{ key: "price", value: "250000", currency: "EUR" }],
    images: images.map(large => ({ large })),
    owner: { name: "DO_NOT_IMPORT_CONTACT" }, description: "DO_NOT_COPY_MARKETING",
  };
  return `<html><head><title>Storia property</title><link rel="canonical" href="${url}">
    <script type="application/ld+json">${JSON.stringify({ "@graph": [entity] })}</script>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { ad } } })}</script>
    </head><body><h1>Property</h1></body></html>`;
}
