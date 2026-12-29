"use client";
import { useMarket, Localized } from "@/components/market-provider";
import Image from "next/image";
import { useState } from "react";
import { ArrowUp, X } from "lucide-react";
export function PhotoPicker({ photos, onChange, single = false, onBusyChange, uploadEndpoint = "/api/media" }: {
    photos: string[];
    onChange: (photos: string[]) => void;
    single?: boolean;
    onBusyChange?: (busy: boolean) => void;
    uploadEndpoint?: string;
}) {
    const { t } = useMarket();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    return <div className="photo-picker">
    <div className={single ? "profile-photo-preview" : "photo-preview-grid"}>
      {photos.map((src, index) => <div className="photo-preview" key={src}>
        <Image src={src} alt={single ? t("Selected profile photo") : t("Property photo {0}{1}", { "0": index + 1, "1": index === 0 ? ", cover image" : "" })} width={160} height={120} unoptimized/>
        <button type="button" className="photo-remove" disabled={busy} aria-label={t("Remove {0}", { "0": single ? "profile photo" : `photo ${index + 1}` })} onClick={() => onChange(photos.filter(p => p !== src))}><X size={15}/></button>
        {!single && index > 0 && <button type="button" className="photo-cover" disabled={busy} onClick={() => onChange([src, ...photos.filter(p => p !== src)])}><ArrowUp size={12}/><Localized text={"Make cover"}/></button>}
        {!single && index === 0 && <span className="cover-label"><Localized text={"Cover photo"}/></span>}
      </div>)}
    </div>
    <label className="upload-label">{single ? t("Profile photo") : t("Property photos")}
      <input type="file" accept="image/jpeg,image/png,image/webp" multiple={!single} disabled={busy} onChange={async (event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (!files.length)
                return;
            setError("");
            if (!single && photos.length + files.length > 12) {
                setError("You can add up to 12 property photos.");
                return;
            }
            setBusy(true);
            onBusyChange?.(true);
            const uploaded = single ? [] : [...photos];
            try {
                for (const file of files) {
                    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) {
                        throw new Error("Choose JPG, PNG or WebP images up to 5 MB each.");
                    }
                    const bitmap = await createImageBitmap(file);
                    const pixels = bitmap.width * bitmap.height;
                    bitmap.close();
                    if (pixels > 40000000)
                        throw new Error("Please resize images larger than 40 megapixels before uploading.");
                    const form = new FormData();
                    form.set("file", file);
                    const response = await fetch(uploadEndpoint, { method: "POST", body: form });
                    const result: {
                        url?: string;
                        error?: string;
                    } = await response.json();
                    if (!response.ok || !result.url)
                        throw new Error(result.error || "Photo upload failed. Try again.");
                    uploaded.push(result.url);
                    onChange([...uploaded]);
                }
            }
            catch (e) {
                setError(e instanceof Error ? e.message : "Unable to upload that image.");
            }
            finally {
                setBusy(false);
                onBusyChange?.(false);
            }
        }}/>
    </label>
    <p className="small muted">{busy ? t("Uploading photos...") : t("JPG, PNG or WebP, up to 5 MB each.{0}", { "0": single ? " Choose a photo, then save the profile." : " Up to 12 photos. The first is your cover image." })}</p>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
  </div>;
}
