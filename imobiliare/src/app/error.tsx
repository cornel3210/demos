"use client";
import { Localized } from "@/components/market-provider";
import { useEffect } from "react";
export default function ErrorPage({ error, reset }: {
    error: Error & {
        digest?: string;
    };
    reset: () => void;
}) {
    useEffect(() => { console.error("Page error", error); }, [error]);
    return <main className="empty-state"><h1><Localized text={"A little interruption."}/></h1><p><Localized text={"We couldn\u2019t load this page. Please try again."}/></p>{error.digest && <p className="small muted"><Localized text={"Reference: "}/>{error.digest}</p>}<button className="button primary" onClick={reset}><Localized text={"Try again"}/></button></main>;
}
