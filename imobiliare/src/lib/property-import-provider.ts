import { importPhotoUrl, importSource, parseImportHtml } from "./property-import-source";
import { parseImportSearch } from "./property-import-search";
import { isPropertySearchUrl, isStoriaSearchUrl } from "./property-import-types";
import { parseStoriaImportHtml, storiaImportPhotoUrl, storiaImportSource } from "./property-import-storia";

export type PropertyImportProvider = {
  name: string; homepage: string;
  source: typeof importSource; photoUrl: typeof importPhotoUrl;
  parse: typeof parseImportHtml; search: (html: string, url: string) => ReturnType<typeof parseImportSearch>;
  isSearchUrl: typeof isPropertySearchUrl;
};
export const imobiliareImportProvider: PropertyImportProvider = {
  name: "imobiliare.ro", homepage: "https://www.imobiliare.ro/",
  source: importSource, photoUrl: importPhotoUrl, parse: parseImportHtml,
  search: parseImportSearch, isSearchUrl: isPropertySearchUrl,
};
export const storiaImportProvider: PropertyImportProvider = {
  name: "storia.ro", homepage: "https://www.storia.ro/",
  source: storiaImportSource, photoUrl: storiaImportPhotoUrl, parse: parseStoriaImportHtml,
  isSearchUrl: isStoriaSearchUrl,
  search: (html, url) => parseImportSearch(html, url, {
    name: "storia.ro", isSearchUrl: isStoriaSearchUrl, source: storiaImportSource, listingPath: /^\/(?:hpr\/)?ro\/oferta\//,
    selector: 'main [data-cy^="search.listing."] a[href]', strictPageStep: true,
  }),
};
