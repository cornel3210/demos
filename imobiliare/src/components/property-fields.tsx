"use client";
import type { PropertyField, PropertyType } from "@/lib/property-model";
import { displayNumber, fieldsFor, fieldUnit, isResidential, propertyOptionLabel, storedNumber, termsFields } from "@/lib/property-model";
import { useMarket } from "./market-provider";

export function visibleTerms(type: PropertyType, mode: "buy" | "rent"): [string, PropertyField][] {
  return Object.entries(termsFields).filter(([key]) =>
    (!["fees", "deposit", "minimumLeaseMonths", "petPolicy"].includes(key) || mode === "rent") &&
    (key !== "petPolicy" || isResidential(type)) && (key !== "hoaMonthly" || isResidential(type)));
}
export function readFields(form: FormData, fields: [string, PropertyField][], prefix: string, market: "ro" | "us") {
  return Object.fromEntries(fields.map(([key, field]) => {
    const raw = String(form.get(`${prefix}${key}`) ?? "");
    return [key, field.kind === "number" ? raw === "" ? null : storedNumber(Number(raw), field, market)
      : field.kind === "text" ? raw || null : raw];
  }));
}
export function FieldInput({ name, field, value, market, onChange }: {
  name: string; field: PropertyField; value: unknown; market: "ro" | "us";
  onChange?: (value: string | number | null) => void;
}) {
  const { t } = useMarket();
  const unit = fieldUnit(field, market);
  const label = `${t(field.label === "Usable interior area" && market === "us" ? "Interior area" : field.label)}${unit ? ` (${unit})` : ""}`;
  const displayed = typeof value === "number" ? Number(displayNumber(value, field, market).toFixed(8)) : typeof value === "string" ? value : "";
  const shared = { name, ...(onChange ? { value: displayed } : { defaultValue: displayed }) };
  return <label>{label}{field.kind === "select" ?
    <select {...shared} onChange={onChange ? e => onChange(e.target.value) : undefined}>
      {field.choices?.map(choice => <option key={choice} value={choice}>{propertyOptionLabel(choice, t)}</option>)}
    </select> : field.kind === "text" ?
      field.maxLength && field.maxLength > 200 ? <textarea {...shared} rows={3} maxLength={field.maxLength} onChange={onChange ? e => onChange(e.target.value || null) : undefined}/> :
        <input {...shared} maxLength={field.maxLength ?? 200} onChange={onChange ? e => onChange(e.target.value || null) : undefined}/> :
      <input {...shared} type="number" required={field.required} min={field.min === undefined ? undefined : displayNumber(field.min, field, market)}
        max={field.max === undefined ? undefined : displayNumber(field.max, field, market)} step={field.integer ? 1 : field.step ?? "any"}
        onChange={onChange ? e => onChange(e.target.value === "" ? null : storedNumber(Number(e.target.value), field, market)) : undefined}/>}
  </label>;
}
const essential = new Set(["rooms", "bedrooms", "bathrooms", "usableAreaSqm", "areaSqm", "plotAreaSqm", "yearBuilt",
  "parkingSpaces", "designation", "use", "frontageM", "access", "floor", "buildingFloors",
  "apartmentKind", "houseKind", "officeKind", "commercialKind", "industrialKind", "clearHeightM", "loadingDocks"]);
export function PropertyFields({ type, market, values, onChange }: {
  type: PropertyType; market: "ro" | "us"; values: Record<string, unknown>;
  onChange: (key: string, value: string | number | null) => void;
}) {
  const { t } = useMarket();
  const fields = fieldsFor(type, market);
  function render(entries: [string, PropertyField][]) {
    return <div className="property-fields-grid">{entries.map(([key, field]) =>
      <FieldInput key={key} name={`details.${key}`} field={field} market={market}
        value={values[key] === undefined ? type === "Studio" && key === "rooms" ? 1 : type === "Studio" && key === "bedrooms" ? 0
          : field.kind === "select" ? "unknown" : null : values[key]}
        onChange={value => onChange(key, value)}/>)}</div>;
  }
  return <>
    {type === "Studio" && <p className="callout">{t("A studio defaults to one room in Romania or zero separate bedrooms in the US. You can change this count.")}</p>}
    {render(fields.filter(([key]) => essential.has(key)))}
    <details className="property-advanced"><summary>{t("More property details")}</summary>{render(fields.filter(([key]) => !essential.has(key)))}</details>
  </>;
}
