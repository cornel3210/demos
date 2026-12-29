"use client";
import { useMarket, Localized } from "@/components/market-provider";
import { numberLocale } from "@/lib/market";
import Link from "next/link";
import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, LoaderCircle, MessageCircle, Send } from "lucide-react";
import type { Conversation, ConversationDetail, Message, User } from "@/lib/types";
import { api, useApp } from "./provider";
import { Avatar } from "./avatar";
type InboxData = {
    conversations: Conversation[];
    total: number;
    page: number;
};
export function ConversationInbox({ selectedId, version = 0, title = "Conversations" }: {
    selectedId?: string;
    version?: number;
    title?: string;
}) {
    const { t, language } = useMarket();
    const [data, setData] = useState<InboxData | null>(null);
    const [page, setPage] = useState(0);
    const [error, setError] = useState("");
    useEffect(() => {
        let active = true;
        const refresh = async () => {
            if (document.visibilityState !== "visible")
                return;
            try {
                const result = await api<InboxData>(`conversations?page=${page}`);
                if (active) {
                    setData(result);
                    setError("");
                }
            }
            catch (e) {
                if (active)
                    setError(e instanceof Error ? e.message : "Unable to load your inbox.");
            }
        };
        void refresh();
        const timer = setInterval(refresh, 10000);
        window.addEventListener("focus", refresh);
        document.addEventListener("visibilitychange", refresh);
        return () => { active = false; clearInterval(timer); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
    }, [page, version]);
    return <aside className={`inbox-panel ${selectedId ? "inbox-with-thread" : ""}`} aria-label={t("Your conversations")}>
    <h2>{title}</h2>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    {!data && !error && <p className="muted"><Localized text={"Opening your inbox..."}/></p>}
    {data?.total === 0 && <div className="empty-state"><MessageCircle size={28}/><h3><Localized text={"Your next conversation starts with a home."}/></h3><p><Localized text={"Open a property posting and message its poster."}/></p><Link href="/?mode=buy" className="text-button"><Localized text={"Explore properties"}/><ArrowRight size={14}/></Link></div>}
    {data?.conversations.map(c => <Link key={c.id} href={`/messages/${c.id}`} className={`conversation-link ${selectedId === c.id ? "conversation-selected" : ""} ${c.unread > 0 ? "conversation-unread" : ""}`} aria-current={selectedId === c.id ? "page" : undefined}>
      <Avatar name={c.other.name} url={c.other.avatarUrl}/>
      <div><strong>{c.other.name}</strong><span>{c.address}</span><p>{c.lastMessage}</p><time dateTime={c.updatedAt}>{new Date(c.updatedAt).toLocaleString(numberLocale(language), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time></div>
      {c.unread > 0 && <span className="unread-badge" aria-label={t("{0} unread messages", { "0": c.unread })}>{c.unread}</span>}
    </Link>)}
    {data && data.total > 20 && <div className="admin-pagination"><button className="button" disabled={page === 0} onClick={() => { setData(null); setPage(p => p - 1); }}><Localized text={"Previous"}/></button><button className="button" disabled={(page + 1) * 20 >= data.total} onClick={() => { setData(null); setPage(p => p + 1); }}><Localized text={"Next"}/></button></div>}
  </aside>;
}
function Thread({ id, user, onRead }: {
    id: string;
    user: User;
    onRead: () => void;
}) {
    const { t, language } = useMarket();
    const [detail, setDetail] = useState<ConversationDetail | null>(null);
    const [messages, setMessages] = useState<Message[]>([]);
    const [hasOlder, setHasOlder] = useState(false);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [message, setMessage] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const initial = useRef(true);
    const nearBottom = useRef(true);
    const latestKnown = useRef(0);
    const scroll = useRef<HTMLDivElement>(null);
    const pending = useRef<{
        message: string;
        clientId: string;
    } | null>(null);
    const merge = useCallback((incoming: Message[]) => {
        incoming.forEach(m => { latestKnown.current = Math.max(latestKnown.current, m.id); });
        setMessages(current => {
            const rows = new Map(current.map(m => [m.id, m]));
            incoming.forEach(m => rows.set(m.id, m));
            return [...rows.values()].sort((a, b) => a.id - b.id);
        });
    }, []);
    const refresh = useCallback(async () => {
        const result = await api<ConversationDetail>(`conversations/${id}`);
        const known = latestKnown.current;
        let first = result.messages[0]?.id;
        let hasPrevious = result.hasOlder;
        while (known > 0 && first !== undefined && first > known && hasPrevious) {
            const previous = await api<ConversationDetail>(`conversations/${id}?before=${first}`);
            result.messages.unshift(...previous.messages);
            first = previous.messages[0]?.id;
            hasPrevious = previous.hasOlder;
        }
        return result;
    }, [id]);
    const display = useCallback(async (result: ConversationDetail) => {
        setDetail(result);
        merge(result.messages);
        if (initial.current) {
            setHasOlder(result.hasOlder);
            initial.current = false;
        }
        const last = result.messages.at(-1);
        if (last && nearBottom.current && document.visibilityState === "visible" && result.conversation.unread > 0) {
            await api(`conversations/${id}/read`, "POST", { throughId: last.id });
            onRead();
        }
    }, [id, merge, onRead]);
    useEffect(() => {
        let active = true;
        const load = async () => {
            if (document.visibilityState !== "visible")
                return;
            try {
                const result = await refresh();
                if (active) {
                    await display(result);
                    if (active)
                        setError("");
                }
            }
            catch (e) {
                if (active)
                    setError(e instanceof Error ? e.message : "Unable to load this conversation.");
            }
        };
        void load();
        const timer = setInterval(load, 5000);
        window.addEventListener("focus", load);
        return () => { active = false; clearInterval(timer); window.removeEventListener("focus", load); };
    }, [refresh, display]);
    useEffect(() => {
        if (nearBottom.current && scroll.current)
            scroll.current.scrollTop = scroll.current.scrollHeight;
    }, [messages]);
    return <section className="message-thread" aria-label={t("Property conversation")}>
    <Link href="/messages" className="text-button thread-back"><ArrowLeft size={14}/><Localized text={"All conversations"}/></Link>
    {detail && <header className="thread-heading">
      {detail.conversation.photo && <Image src={detail.conversation.photo} alt={detail.conversation.address} width={72} height={60} unoptimized/>}
      <div><h2>{detail.conversation.other.name}</h2>{detail.conversation.status === "active" ? <Link className="text-button" href={`/homes/${detail.conversation.listingId}`}>{detail.conversation.address}<ArrowRight size={13}/></Link> : <p>{detail.conversation.address}<Localized text={" \u00B7 Posting withdrawn"}/></p>}<p className="small muted"><Localized text={"Private conversation \u00B7 "}/>{detail.conversation.mode === "buy" ? t("For sale") : t("For rent")}</p></div>
    </header>}
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    {!detail && !error && <p className="page-loading"><Localized text={"Loading conversation..."}/></p>}
    {detail && <>
      <div className="message-history" ref={scroll} role="log" aria-label={t("Messages")} aria-live="polite" onScroll={e => {
                const el = e.currentTarget;
                const wasNear = nearBottom.current;
                nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
                if (!wasNear && nearBottom.current)
                    void refresh().then(display).catch(e => setError(e instanceof Error ? e.message : "Unable to mark messages read."));
            }}>
        {hasOlder && <button className="text-button load-older" disabled={loadingOlder} onClick={async () => {
                    setLoadingOlder(true);
                    const el = scroll.current;
                    const oldHeight = el?.scrollHeight ?? 0;
                    const oldTop = el?.scrollTop ?? 0;
                    nearBottom.current = false;
                    try {
                        const result = await api<ConversationDetail>(`conversations/${id}?before=${messages[0].id}`);
                        merge(result.messages);
                        setHasOlder(result.hasOlder);
                        requestAnimationFrame(() => {
                            if (el)
                                el.scrollTop = oldTop + el.scrollHeight - oldHeight;
                        });
                    }
                    catch (e) {
                        setError(e instanceof Error ? e.message : "Unable to load earlier messages.");
                    }
                    finally {
                        setLoadingOlder(false);
                    }
                }}>{loadingOlder ? t("Loading...") : t("Load earlier messages")}</button>}
        {messages.map(m => <article key={m.id} className={`message-bubble ${m.senderId === user.id ? "message-own" : ""}`}>
          <strong>{m.senderId === user.id ? t("You") : detail.conversation.other.name}</strong><p>{m.body}</p><time dateTime={m.createdAt}>{new Date(m.createdAt).toLocaleString(numberLocale(language), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
        </article>)}
      </div>
      <form className="form-stack message-compose" onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setError("");
                const trimmed = message.trim();
                if (!pending.current || pending.current.message !== trimmed)
                    pending.current = { message: trimmed, clientId: crypto.randomUUID() };
                try {
                    await api(`conversations/${id}/messages`, "POST", pending.current);
                    setMessage("");
                    pending.current = null;
                    nearBottom.current = true;
                    await display(await refresh());
                    onRead();
                }
                catch (e) {
                    setError(e instanceof Error ? e.message : "Unable to send your message.");
                }
                finally {
                    setBusy(false);
                }
            }}>
        <label><Localized text={"Your message"}/><textarea rows={3} minLength={1} maxLength={2000} required disabled={busy} value={message} onChange={e => setMessage(e.target.value)} placeholder={t("Ask a question or share an update...")}/></label>
        <div><span className="small muted"><Localized text={"Refreshes every 5 seconds. No email or SMS."}/></span><button className="button primary" disabled={busy || !message.trim()}>{busy ? t("Sending...") : t("Send message")}<Send size={15}/></button></div>
      </form>
    </>}
  </section>;
}
function Messaging({ user, conversationId }: {
    user: User;
    conversationId?: string;
}) {
    const [version, setVersion] = useState(0);
    const read = useCallback(() => setVersion(v => v + 1), []);
    return <div className={`messaging-layout ${conversationId ? "has-thread" : ""}`}><ConversationInbox selectedId={conversationId} version={version}/>
    {conversationId ? <Thread key={conversationId} id={conversationId} user={user} onRead={read}/> : <div className="empty-state message-placeholder"><MessageCircle size={40}/><h2><Localized text={"A little conversation. A new beginning."}/></h2><p><Localized text={"Select a conversation, or message a poster from a community property listing."}/></p></div>}
  </div>;
}
export function MessagesExperience({ conversationId }: {
    conversationId?: string;
}) {
    const { user, loading, openAuth } = useApp();
    return <main className="collection-page messages-page"><div className="eyebrow"><MessageCircle size={15}/><Localized text={"YOUR INBOX"}/></div><h1><Localized text={"Good questions. "}/><span><Localized text={"Real connections."}/></span></h1><p className="collection-subtitle"><Localized text={"Private conversations about properties, all in one place."}/></p>
    {loading ? <LoaderCircle className="spin"/> : user ? <Messaging key={user.id} user={user} conversationId={conversationId}/> : <div className="empty-state"><h2><Localized text={"Sign in to your messages."}/></h2><button className="button primary" onClick={openAuth}><Localized text={"Sign in"}/><ArrowRight size={16}/></button></div>}
  </main>;
}
