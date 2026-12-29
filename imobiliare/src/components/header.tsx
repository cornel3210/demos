"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowUpRight, Compass, Heart, HousePlus, LogOut, UserRound } from "lucide-react";
import { useApp } from "./provider";
import { Avatar } from "./avatar";
import { useMarket, Localized } from "./market-provider";
export function Header() {
    const { market, brand, language, setLanguage, t } = useMarket();
    const buyHref = market === "ro" ? "/?mode=buy" : "/?mode=buy&q=Austin%2C+TX";
    const rentHref = market === "ro" ? "/?mode=rent" : "/?mode=rent&q=Austin%2C+TX";
    const { user, impersonator, favorites, openAuth, signOut } = useApp();
    const path = usePathname();
    return <>
    <div className="demo-strip"><span className="demo-dot"/><Localized text={" A local marketplace prototype. "}/><span><Localized text={"Sample homes are fictional. Community postings are unverified."}/></span><Link href="/about"><Localized text={"About this project "}/><ArrowUpRight size={12}/></Link></div>
    <header className={`site-header ${user ? "signed-in-header" : ""}`}>
      <Link href="/" className="brand" aria-label={t("{0} home", { "0": brand })}><span className="brand-symbol"><Compass size={24} strokeWidth={1.6}/></span>{market === "ro" ? <><Localized text={"atlas"}/><span className="brand-light"><Localized text={"imobiliar"}/></span></> : <><Localized text={"home"}/><span className="brand-light"><Localized text={"atlas"}/></span></>}<span className="brand-period">.</span></Link>
      <nav className="main-nav" aria-label={t("Main navigation")}>
        {user ? <>
          <Link href="/"><Localized text={"My home"}/></Link>
          <Link href="/messages" className={path.startsWith("/messages") ? "active" : ""}><Localized text={"Messages"}/></Link>
          <Link href="/my-listings" className={path.startsWith("/my-listings") ? "active" : ""}><Localized text={"My properties"}/></Link>
        </> : <>
          <Link href={buyHref} className={path === "/" ? "nav-discovery" : ""}><Localized text={"Buy a home"}/></Link>
          <Link href={rentHref}><Localized text={"Find a rental"}/></Link>
        </>}
        <Link href="/post" className="button primary add-listing-nav" aria-current={path === "/post" ? "page" : undefined}><HousePlus size={16}/><Localized text={"Add a listing"}/></Link>
      </nav>
      <div className="header-actions">
        {market === "ro" && <label className="language-switch"><span className="sr-only"><Localized text={"Language"}/></span><select aria-label={t("Language")} value={language} onChange={event => setLanguage(event.target.value === "ro" ? "ro" : "en")}><option value="ro"><Localized text={"RO"}/></option><option value="en"><Localized text={"EN"}/></option></select></label>}
        <Link href="/saved" aria-label={t("Saved homes")} className={`saved-nav ${path === "/saved" ? "active" : ""}`}><Heart size={18}/><span><Localized text={"Saved homes"}/></span>{favorites.length > 0 && <span className="count-badge">{favorites.length}</span>}</Link>
        {user ? <>
          <Link className="partner-link" href={buyHref}><Localized text={"Buy a home"}/></Link>
          <Link className="partner-link" href={rentHref}><Localized text={"Find a rental"}/></Link>
          {(user.role === "broker" || user.role === "admin") && <Link className="partner-link" href="/workspace"><Localized text={"Workspace"}/></Link>}
          {user.role === "admin" && <Link className="partner-link" href="/admin"><Localized text={"Admin"}/></Link>}
          <Link className="profile-link" href="/profile" aria-label={t("Profile for {0}", { "0": user.name })} title={t("{0} \u00B7 {1}", { "0": user.name, "1": user.role })}><Avatar name={user.name} url={user.avatarUrl}/></Link>
          <button className="icon-button sign-out-button" aria-label={impersonator ? t("Sign out completely") : t("Sign out {0}", { "0": user.name })} title={impersonator ? t("Sign out of the admin session completely") : t("Sign out")} onClick={signOut}><LogOut size={15}/></button>
        </> : <button className="button sign-in" onClick={openAuth}><UserRound size={16}/><Localized text={"Sign in"}/></button>}
      </div>
    </header>
  </>;
}
export function Footer() {
    const { brand, market, t } = useMarket();
    return <footer className="site-footer">
    <span><Localized text={"Good places. New beginnings."}/></span>
    <div><Link href="/about"><Localized text={"About & data"}/></Link><Link href="/privacy"><Localized text={"Privacy"}/></Link><span>{market === "ro" ? t("Non-discriminatory housing") : t("Equal housing opportunity")}</span><span>© {new Date().getFullYear()} {brand}</span></div>
  </footer>;
}
