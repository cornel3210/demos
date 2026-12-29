"use client";
import { useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowDownWideNarrow, ArrowRight, Check, ChevronDown, Compass, Heart, List, Map as MapIcon, MapPin, Search, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { neighborhoods } from "@/lib/listings";
import { filtersForMarket, parseFilters, propertyFilterFields, searchListings, serializeFilters } from "@/lib/search";
import { displayNumber, fieldUnit, isResidential, propertyOptionLabel, propertyTypes, storedNumber, type PropertyField } from "@/lib/property-model";
import { useMarket, Localized } from "./market-provider";
import { priceLabel } from "@/lib/listings";
import type { Listing, SearchFilters } from "@/lib/types";
import { PropertyCard } from "./property-card";
import { api, Modal, useApp } from "./provider";
import { LocationNotice, type DiscoveryLocationState } from "./discovery-location";
import { localDiscoveryFilters } from "@/lib/discovery-location";
const PropertyMap = dynamic(() => import("./property-map"), { ssr: false, loading: () => <div className="map-loading"><Compass className="spin"/><span><Localized text={"Finding your bearings\u2026"}/></span></div> });
export function SearchExperience({ inventory, discovery }: {
    inventory: Listing[];
    discovery: DiscoveryLocationState;
}) {
    const { market, city, language, t } = useMarket();
    const defaultFilters = useMemo(() => filtersForMarket(market), [market]);
    const params = useSearchParams();
    const router = useRouter();
    const { user, openAuth, notify, reload } = useApp();
    const parsed = useMemo(() => {
        try {
            return { filters: parseFilters(new URLSearchParams(params.toString()), market), error: "" };
        }
        catch {
            return { filters: defaultFilters, error: "Some search filters are invalid. Reset filters to continue." };
        }
    }, [params, market, defaultFilters]);
    const automatic = !params.has("q") && !params.has("bounds") && !parsed.error;
    const local = automatic ? localDiscoveryFilters(inventory, parsed.filters, market, discovery.location) : { filters: parsed.filters, fallback: false };
    const f = local.filters;
    const results = useMemo(() => parsed.error ? [] : searchListings(inventory, f), [inventory, f, parsed.error]);
    const [selected, setSelected] = useState<string | null>(null);
    const [filtersOpen, setFiltersOpen] = useState(false);
    const [saveOpen, setSaveOpen] = useState(false);
    const [saveTooltipDismissed, setSaveTooltipDismissed] = useState(false);
    const [mobileMap, setMobileMap] = useState(false);
    const [saving, setSaving] = useState(false);
    const [query, setQuery] = useState(f.q);
    const [suggestions, setSuggestions] = useState(false);
    const inputRef = useRef<HTMLInputElement>(null);
    const normalize = (value: string) => value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    const suggestionValues = [...new Set([...(market === "us" ? ["Austin, TX", ...neighborhoods, "78704", "78702"] : ["București", "Ilfov"]), ...inventory.flatMap(l => [l.city, l.neighborhood, l.zip])])].filter((s): s is string => typeof s === "string" && !!s && normalize(s).includes(normalize(query))).slice(0, 6);
    function update(patch: Partial<SearchFilters>, replace = false) {
        const href = `/?${serializeFilters({ ...f, ...patch })}`;
        if (replace)
            router.replace(href, { scroll: false });
        else
            router.push(href, { scroll: false });
    }
    function chooseLocation(value: string) {
        discovery.remember(value);
        setQuery(value);
        setSuggestions(false);
        update({ q: value, bounds: null });
    }
    function chooseType(value: string) {
        const type = propertyTypes.find(type => type === value) ?? "";
        const residential = !type || isResidential(type);
        const allowed = new Set(propertyFilterFields(type, market).map(([key]) => key));
        update({
            type,
            attributes: Object.fromEntries(Object.entries(f.attributes).filter(([key]) => allowed.has(key))),
            rooms: residential ? f.rooms : null,
            bedrooms: residential ? f.bedrooms : null,
            bathrooms: type === "Land" ? null : f.bathrooms,
            pets: residential && f.pets,
        });
    }
    return <main className="discovery">
    <section className="discovery-intro">
      <div><div className="eyebrow"><span /><Localized text={"YOUR NEXT CHAPTER, MAPPED OUT"}/></div>
        <h1><Localized text={"Find a place to "}/><span><Localized text={"make your own."}/></span></h1>
        <p><Localized text={"More than an address. A little more you."}/></p>
      </div>
      <div className="intro-note"><div className="note-icon"><Compass size={24} strokeWidth={1.4}/></div><div><strong><Localized text={"Big possibilities. Local perspective."}/></strong><p>{market === "ro" ? t("Explore Bucharest and Ilfov, one property at a time.") : t("Explore our Austin collection, one home at a time.")}</p></div><span className="hand-arrow">↗</span></div>
    </section>
    {automatic && <LocationNotice discovery={discovery} fallback={local.fallback} onChange={() => inputRef.current?.focus()}/>}
    <section className="search-toolbar" aria-label={t("Search and filters")}>
      <div className="mode-switch" aria-label={t("Listing type")}>
        <button className={f.mode === "buy" ? "selected" : ""} aria-pressed={f.mode === "buy"} onClick={() => update({ mode: "buy", min: null, max: null, pets: false, bounds: null })}><Localized text={"For sale"}/></button>
        <button className={f.mode === "rent" ? "selected" : ""} aria-pressed={f.mode === "rent"} onClick={() => update({ mode: "rent", min: null, max: null, bounds: null })}><Localized text={"For rent"}/></button>
      </div>
      <form className="location-search" role="search" onSubmit={e => { e.preventDefault(); chooseLocation(inputRef.current?.value ?? query); }}>
        <MapPin size={18}/>
        <input ref={inputRef} key={f.q} defaultValue={f.q} maxLength={120} aria-label={t("City, neighborhood, ZIP or address")} placeholder={t("City, neighborhood, ZIP\u2026")} autoComplete="off" onChange={e => { discovery.pause(); setQuery(e.target.value); setSuggestions(true); }} onFocus={e => { discovery.pause(); setQuery(e.target.value); setSuggestions(true); }} onBlur={() => setTimeout(() => setSuggestions(false), 150)} onKeyDown={e => {
            if (e.key === "Escape")
                setSuggestions(false);
        }}/>
        <button aria-label={t("Search homes")} className="search-submit"><Search size={18}/></button>
        {suggestions && suggestionValues.length > 0 && <div className="location-suggestions">
          <span className="suggestion-heading"><Localized text={"EXPLORE LOCATIONS"}/></span>
          {suggestionValues.map(s => <button type="button" key={s} onMouseDown={e => e.preventDefault()} onClick={() => chooseLocation(s)}><MapPin size={15}/>{s}<ArrowRight size={14}/></button>)}
        </div>}
      </form>
      <select className={`filter-button home-type-filter ${f.type ? "filter-active" : ""}`} aria-label={t("Home type")} value={f.type} onChange={e => chooseType(e.target.value)}>
        <option value="">{t("Home type")}</option>{propertyTypes.map(type => <option key={type} value={type}>{t(type)}</option>)}
      </select>
      <button className={`filter-button ${f.min !== null || f.max !== null ? "filter-active" : ""}`} onClick={() => setFiltersOpen(true)}><Localized text={"Price"}/><ChevronDown size={15}/></button>
      <button className="filter-button all-filters" aria-label={t("Filters")} onClick={() => setFiltersOpen(true)}><SlidersHorizontal size={16}/><span><Localized text={"Filters"}/></span></button>
      <button className="button save-search" aria-label={t("Save search")} aria-describedby="save-search-tooltip" data-tooltip-dismissed={saveTooltipDismissed || undefined}
        onMouseEnter={() => setSaveTooltipDismissed(false)} onFocus={() => setSaveTooltipDismissed(false)} onKeyDown={e => { if (e.key === "Escape") setSaveTooltipDismissed(true); }}
        onClick={() => { setSaveTooltipDismissed(true); if (user) setSaveOpen(true); else openAuth(); }}><Heart size={16}/><Localized text={"Save search"}/>
        <span id="save-search-tooltip" role="tooltip" className="save-search-tooltip">{t("Save your location and filters to your account so you can repeat this search later without setting them up again.")}</span>
      </button>
    </section>
    {(f.min !== null || f.max !== null || f.bedrooms !== null || f.rooms !== null || f.bathrooms !== null || f.type || f.pets || f.bounds || f.vat || Object.keys(f.attributes).length > 0) && <div className="active-filters">
      {f.min !== null && <button onClick={() => update({ min: null })}><Localized text={"From "}/>{priceLabel({ price: f.min, mode: f.mode, market }, language)}<X size={13}/></button>}
      {f.max !== null && <button onClick={() => update({ max: null })}><Localized text={"Up to "}/>{priceLabel({ price: f.max, mode: f.mode, market }, language)}<X size={13}/></button>}
      {f.bedrooms !== null && <button onClick={() => update({ bedrooms: null })}>{f.bedrooms}<Localized text={"+ beds"}/><X size={13}/></button>}
      {f.rooms !== null && <button onClick={() => update({ rooms: null })}>{f.rooms}{t("+ rooms")}<X size={13}/></button>}
      {f.bathrooms !== null && <button onClick={() => update({ bathrooms: null })}>{f.bathrooms}<Localized text={"+ baths"}/><X size={13}/></button>}
      {f.type && <button onClick={() => update({ type: "", attributes: {} })}>{t(f.type)}<X size={13}/></button>}
      {f.vat && <button onClick={() => update({ vat: "" })}>{t(`TVA ${f.vat}`)}<X size={13}/></button>}
      {Object.entries(f.attributes).map(([key, value]) => {
        const field = propertyFilterFields(f.type, market).find(([name]) => name === key)?.[1];
        const label = typeof value === "string" ? t(value) : [value.min, value.max].map(n => n === null ? "" : field ? Number(displayNumber(n, field, market).toFixed(2)) : n).join(" - ");
        return <button key={key} onClick={() => update({ attributes: Object.fromEntries(Object.entries(f.attributes).filter(([name]) => name !== key)) })}>{t(field?.label ?? key)}: {label}{field && fieldUnit(field, market) ? ` ${fieldUnit(field, market)}` : ""}<X size={13}/></button>;
      })}
      {f.pets && f.mode === "rent" && <button onClick={() => update({ pets: false })}><Localized text={"Cats & dogs"}/><X size={13}/></button>}
      {f.bounds && <button onClick={() => update({ bounds: null })}><Localized text={"Map area"}/><X size={13}/></button>}
      <button className="clear-filters" onClick={() => update({ ...defaultFilters, mode: f.mode, q: f.q })}><Localized text={"Clear all"}/></button>
    </div>}
    <div className="results-layout">
      <section className={`results-panel ${mobileMap ? "mobile-hidden" : ""}`} aria-label={t("Property results")}>
        <div className="results-heading">
          <div><div className="breadcrumb">{market === "ro" ? t("Romania") : t("United States")} <span>/</span> {f.q || city}</div><h2>{f.q || city} <span><Localized text={"homes "}/>{f.mode === "buy" ? t("for sale") : t("for rent")}</span></h2>
            <p aria-live="polite"><strong>{results.length}<Localized text={" homes"}/></strong><Localized text={" to start your next chapter "}/><span className="tiny-dot">·</span><Localized text={" Demo & community collection"}/></p></div>
          <label className="sort-control"><ArrowDownWideNarrow size={16}/><span className="sr-only"><Localized text={"Sort homes"}/></span><select value={f.sort} onChange={e => update({ sort: e.target.value as SearchFilters["sort"] }, true)}>
            <option value="recommended"><Localized text={"Recommended"}/></option><option value="newest"><Localized text={"Newest first"}/></option><option value="price-asc"><Localized text={"Price: low to high"}/></option><option value="price-desc"><Localized text={"Price: high to low"}/></option>
          </select></label>
        </div>
        {parsed.error && <div className="form-error" role="alert">{t(parsed.error)}<button className="text-button" onClick={() => update(defaultFilters)}><Localized text={"Reset filters"}/></button></div>}
        {results.length ? <div className="property-grid">{results.map((l, i) => <PropertyCard key={l.id} listing={l} selected={selected === l.id} onSelect={setSelected} priority={i < 2}/>)}</div>
            : <div className="empty-state"><div className="empty-icon"><Search size={30}/></div><h2><Localized text={"A little more room to look."}/></h2><p>{market === "ro" ? t("No demo properties match. Try Bucharest, Ilfov or fewer filters.") : t("No demo homes match this search. Try Austin, a nearby neighborhood, or fewer filters.")}</p><button className="button primary" onClick={() => update({ ...defaultFilters, mode: f.mode })}>{market === "ro" ? t("Explore all Bucharest and Ilfov properties") : t("Explore all Austin homes")}<ArrowRight size={16}/></button></div>}
        <div className="end-note"><Sparkles size={18}/><div><strong><Localized text={"Your next beginning is out there."}/></strong><p><Localized text={"Save a search to pick up right where you left off."}/></p></div></div>
        <p className="inventory-disclaimer"><Localized text={"Sample inventory is fictional with illustrative Unsplash photos. Community postings, photos and credentials are supplied by account holders and are unverified. No MLS affiliation or live market feed."}/></p>
      </section>
      <aside className={`map-panel ${!mobileMap ? "mobile-hidden" : ""}`} aria-label={t("Property map")}>
        <PropertyMap listings={results} selected={selected} onSelect={id => {
            setSelected(id);
            document.getElementById(`card-${id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }} onBounds={bounds => update({ bounds })}/>
        <div className="map-tip"><span className="tip-dot"/><span><Localized text={"A neighborhood to discover. A place to belong."}/></span></div>
      </aside>
    </div>
    <button className="mobile-map-toggle button primary" onClick={() => setMobileMap(!mobileMap)}>{mobileMap ? <List size={18}/> : <MapIcon size={18}/>}{mobileMap ? t("Show {0} homes", { "0": results.length }) : t("Explore map")}</button>
    {filtersOpen && <FilterModal filters={f} onClose={() => setFiltersOpen(false)} onApply={patch => { update(patch); setFiltersOpen(false); }}/>}
    {saveOpen && <Modal title={t("Keep your next chapter close.")} onClose={() => setSaveOpen(false)}>
      <p className="muted"><Localized text={"Save these filters and come back whenever you\u2019re ready."}/></p>
      <div className="saved-query-summary"><MapPin size={20}/><div><strong>{f.q || city}</strong><p>{f.mode === "buy" ? t("For sale") : t("For rent")} · {results.length}<Localized text={" demo homes"}/></p></div></div>
      <form className="form-stack" onSubmit={async (e) => {
                e.preventDefault();
                setSaving(true);
                try {
                    await api("saved-searches", "POST", { name: new FormData(e.currentTarget).get("name"), query: serializeFilters(f) });
                    await reload();
                    setSaveOpen(false);
                    notify("Search saved. Find it in your collection.");
                }
                catch (e) {
                    notify(e instanceof Error ? e.message : "Could not save search.", true);
                }
                finally {
                    setSaving(false);
                }
            }}>
        <label><Localized text={"Search name"}/><input name="name" defaultValue={`${f.q || city} ${f.mode === "buy" ? "homes" : "rentals"}`} required maxLength={80}/></label>
        <p className="callout"><Check size={17}/><Localized text={"Your search is stored in your account. Email alerts are not connected in this demo."}/></p>
        <button className="button primary full" disabled={saving}>{saving ? t("Saving\u2026") : t("Save my search")}</button>
      </form>
    </Modal>}
  </main>;
}
function FilterModal({ filters, onClose, onApply }: {
    filters: SearchFilters;
    onClose: () => void;
    onApply: (filters: SearchFilters) => void;
}) {
    const { market, t } = useMarket();
    const defaultFilters = filtersForMarket(market);
    const [error, setError] = useState("");
    const [type, setType] = useState(filters.type);
    const metric = market === "ro";
    const residential = !type || isResidential(type);
    const fields = propertyFilterFields(type, market);
    const primaryKeys = ["usableAreaSqm", "areaSqm", "plotAreaSqm", "yearBuilt"];
    const primaryFields = primaryKeys.flatMap(key => fields.filter(([name]) => name === key));
    const advancedFields = fields.filter(([key]) => !primaryKeys.includes(key));
    function renderField([key, field]: [string, PropertyField]) {
        const value = filters.type === type ? filters.attributes[key] : undefined;
        const unit = fieldUnit(field, market);
        const label = `${t(field.label)}${unit ? ` (${unit})` : ""}`;
        return field.kind === "number" ? <fieldset className="filter-range" key={key}><legend>{label}</legend><div className="form-row">
          {(["min", "max"] as const).map(bound => <label key={bound}>{t(bound === "min" ? "Minimum" : "Maximum")}<input aria-label={`${t(bound === "min" ? "Minimum" : "Maximum")} ${label}`} name={`${bound}.${key}`} type="number" step={field.integer ? 1 : "any"}
            min={field.min === undefined ? undefined : displayNumber(field.min, field, market)} max={field.max === undefined ? undefined : displayNumber(field.max, field, market)}
            defaultValue={value && typeof value !== "string" && value[bound] !== null ? Number(displayNumber(value[bound], field, market).toFixed(8)) : ""}/></label>)}
        </div></fieldset> : <label key={key}>{label}{field.kind === "select" ? <select name={`attr.${key}`} defaultValue={typeof value === "string" ? value : ""}>
          <option value="">{t("Any")}</option>{field.choices?.map(choice => <option key={choice} value={choice}>{propertyOptionLabel(choice, t)}</option>)}
        </select> : <input name={`attr.${key}`} maxLength={200} defaultValue={typeof value === "string" ? value : ""}/>}</label>;
    }
    return <Modal title={t("A home that fits your life.")} onClose={onClose}>
    <p className="muted"><Localized text={"A few details to help narrow things down."}/></p>
    <form className="form-stack" onSubmit={e => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const p = new URLSearchParams(serializeFilters(filters));
            for (const key of [...p.keys()]) if (key.startsWith("attr.") || key.startsWith("min.") || key.startsWith("max.")) p.delete(key);
            ["min", "max", "rooms", "bedrooms", "bathrooms"].forEach(k => p.set(k, String(data.get(k) ?? "")));
            p.set("type", type);
            p.set("pets", String(data.get("pets") === "on"));
            p.set("vat", String(data.get("vat") ?? ""));
            for (const [key, field] of fields) {
                if (field.kind === "number") for (const bound of ["min", "max"]) {
                    const value = String(data.get(`${bound}.${key}`) ?? "");
                    if (value !== "") p.set(`${bound}.${key}`, String(storedNumber(Number(value), field, market)));
                } else {
                    const value = String(data.get(`attr.${key}`) ?? "");
                    if (value) p.set(`attr.${key}`, value);
                }
            }
            try {
                onApply(parseFilters(p, market));
            }
            catch {
                setError("Enter valid filter ranges with minimum no greater than maximum.");
            }
        }}>
      <h3><Localized text={"Home type"}/></h3><div className="type-options">{(["", ...propertyTypes] as const).map(value => <button type="button" key={value} aria-pressed={type === value} className={type === value ? "chosen" : ""} onClick={() => { setType(value); }}>{t(value || "Any type")}</button>)}</div>
      <h3><Localized text={"Price range "}/>{filters.mode === "rent" && <span className="muted"><Localized text={"(per month)"}/></span>}</h3>
      <div className="form-row"><label><Localized text={"Minimum price"}/><input type="number" name="min" min={0} max={1000000000} defaultValue={filters.min ?? ""} placeholder={t("No minimum")}/></label><label><Localized text={"Maximum price"}/><input type="number" name="max" min={0} max={1000000000} defaultValue={filters.max ?? ""} placeholder={t("No maximum")}/></label></div>
      <h3>{t(type === "Land" ? "Land area" : "Area & year")}</h3>
      <div className="property-fields-grid" key={`primary-${type}`}>{primaryFields.map(renderField)}</div>
      {type !== "Land" && <div className="form-row">{residential && <label>{t(metric ? "Rooms" : "Bedrooms")}<select name={metric ? "rooms" : "bedrooms"} defaultValue={(metric ? filters.rooms : filters.bedrooms) ?? ""}><option value="">{t(metric ? "Any rooms" : "Any beds")}</option>{(metric ? [1, 2, 3, 4, 5, 6, 8, 10] : [0, 1, 2, 3, 4, 5, 6, 8, 10]).map(n => <option key={n} value={n}>{n}{t(metric ? "+ rooms" : "+ beds")}</option>)}</select></label>}<label>{t("Bathrooms")}<select name="bathrooms" defaultValue={filters.bathrooms ?? ""}><option value="">{t("Any baths")}</option>{[0, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5].map(n => <option key={n} value={n}>{n}{t("+ baths")}</option>)}</select></label></div>}
      {metric && <label>{t("TVA treatment")}<select name="vat" defaultValue={filters.vat}><option value="">{t("Any")}</option>{["included", "excluded", "exempt", "not-applicable", "unknown"].map(value => <option key={value} value={value}>{t(`TVA ${value}`)}</option>)}</select></label>}
      {advancedFields.length > 0 && <details className="property-advanced" key={type} open><summary>{t("Property-specific filters")}</summary><div className="property-fields-grid">
        {advancedFields.map(renderField)}
      </div></details>}
      {filters.mode === "rent" && residential && <label className="checkbox-label">      <input type="checkbox" name="pets" defaultChecked={filters.pets}/><Localized text={"Cats & dogs welcome "}/><span className="muted"><Localized text={"(known policies only)"}/></span></label>}
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      <div className="modal-actions"><button type="button" className="text-button" onClick={() => onApply({ ...defaultFilters, mode: filters.mode, q: filters.q })}><Localized text={"Reset filters"}/></button><button className="button primary"><Localized text={"Show homes"}/><ArrowRight size={16}/></button></div>
    </form>
  </Modal>;
}
