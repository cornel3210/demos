# Worklane — Design Plan and User Flows

Companion to [BRD.md](BRD.md).

## 1. Information architecture

| Route | Audience | Purpose |
|-------|----------|---------|
| `#browse` | Everyone | **Find work** — tasks, contracts, jobs |
| `#services` | Everyone | **Hire a service** — provider listings |
| `#mine` | Members | **My listings** — work postings and service listings, edit/close |
| `#messages` | Members | Conversations, unread badge |
| `#saved` | Everyone | Saved listings (this browser) |
| Account menu | Members | Profile, devices, MFA, operator review (operators) |

Header: `Find work · Hire a service · My listings · Messages · Saved` and a single **+ Post or advertise** button. Browse pages have a two-tab switch (Find work / Hire a service) so the audience choice is explicit.

## 2. Data model (content library)

Listings are *postings* in the configurable content library; each posting type has a field schema in `content.json`.

- Work types: `task, small_contract, medium_contract, large_contract, full_time, part_time, temporary, internship` share `jobFields`.
- Service type: `service` overrides the shared fields with service-specific labels/options and adds `providerType`, `credentials`, `yearsExperience`. Adding another type (e.g. `service_package`) is a config edit; marking it a service is one line in `content-config.js` (`serviceTypes`).
- API: `GET /api/jobs?kind=work|service&q&location&type&category&workplace&sort&offset`; `GET /api/schema` returns `serviceTypes` so the UI derives its tabs and forms.
- Messages: thread per (listing, member); closed listings freeze threads.

## 3. User flows

### 3.1 Visitor → member (signup)
```mermaid
flowchart TD
  A[Visit site, browse freely] --> B{Wants to post or message?}
  B -- No --> A
  B -- Yes --> C[Create account]
  C --> D[Email code] --> E[Activation code] --> F[Create passkey]
  F --> G[Upload photo ID + selfie with challenge]
  G --> H[Pending operator review]
  H -- Approved --> I[Member: post, message]
  H -- Rejected --> G
```
Clear state at each step; the UI explains why ID review exists. Signup is hidden if email is not configured.

### 3.2 Seeker finds work
```mermaid
flowchart TD
  A[Find work] --> B[Search / filter / sort]
  B --> C[Open listing detail]
  C --> D{Signed in?}
  D -- No --> E[Sign in to message] --> C
  D -- Yes --> F[Send first message]
  F --> G[Conversation in Messages]
  G --> H[Poster replies; agree off-platform]
```
Shortcut: bookmark a listing to revisit in Saved.

### 3.3 Poster publishes work
```mermaid
flowchart TD
  A[+ Post or advertise] --> B[Choose listing type: I want to hire someone]
  B --> C[Fill type-specific form, optional image]
  C --> D{Valid?}
  D -- No --> C
  D -- Yes --> E[Live; lands on My listings]
  E --> F[Receive messages, edit, or Close]
  F --> G[Closed: leaves search, threads read-only]
```

### 3.4 Provider advertises a service (new)
```mermaid
flowchart TD
  A[Hire a service page: Advertise your services] --> B{Signed in and approved?}
  B -- No --> C[Sign in / signup] --> A
  B -- Yes --> D[Listing type preset to Service offer]
  D --> E[Headline, provider type, category, service area, where work happens]
  E --> F[Describe services, credentials, experience, rate and pricing basis, availability]
  F --> G[Publish -> My listings]
  G --> H[Customers message for quotes]
  H --> I[Edit availability/rates or Close listing]
```

### 3.5 Customer hires a service (new)
```mermaid
flowchart TD
  A[Hire a service] --> B[Search e.g. plumber + my city]
  B --> C[Filter: category, where work happens; sort by rate]
  C --> D[Compare cards: provider, area, rate or Quote on request]
  D --> E[Open detail: credentials, availability, description]
  E --> F[Request a quote message]
  F --> G[Provider replies in Messages]
  G --> H[Agree scope and price off-platform]
```

### 3.6 Messaging
Listing detail → message form → thread created → both parties see it in Messages (unread badge) → replies → listing closed → thread stays readable, reply box replaced by explanation.

### 3.7 Operator moderation
Account menu → Identity review → inspect evidence → approve/reject. Member moderation: block (hides listings and threads), release, terminate (typed confirmation).

## 4. Screen requirements

| Screen | Key elements | Empty / error states |
|--------|--------------|----------------------|
| Browse (work) | Tabs, search + location, type chips, filters, sort, cards | "Your next opportunity is on its way" + Post CTA |
| Browse (services) | Tabs, service hero, search, category/where filters, "Advertise your services" CTA | "No services listed yet" + Advertise CTA |
| Detail modal | Type tag, fields, description, message form (quote request for services) | Sign-in prompt for visitors; Edit button for owner |
| Post/Edit modal | Listing type grouped "I want to hire someone" / "I offer a service", dynamic fields, image | Inline validation messages |
| My listings | Cards with Edit / Close | "Your first posting belongs here" |
| Messages | Thread list, chat, read-only notice on closed | "Good work starts with a hello" |

## 5. Architecture

```mermaid
flowchart LR
  Browser -->|HTTP| Web[web container: Node 24 + SPA]
  Web -->|Unix socket, read-only| IH[identityhub container]
  Web --> DB[(marketplace-data: SQLite)]
  IH --> IDB[(identity-data)]
```
- Content library (`vendor/content`) is upgraded with per-field `maxLength` and IdentityHub binding/event sync.
- Identity events (approved, block, release, erase, terminate) are synchronised transactionally every 15 s.

## 6. Delivery plan

| Phase | Scope | Status |
|-------|-------|--------|
| 1 | Auth, work postings, browse/search, messaging, containers | Done |
| 2 | Service listings, Hire-a-service page, quote requests, unified My listings | Done |
| 3 | Email notifications, reporting workflow, listing expiry job | Proposed |
| 4 | Provider profile pages, ratings/reviews, photo galleries | Proposed |
| 5 | Booking/availability, payments/escrow | Proposed |

## 7. Testing strategy
- Automated: API tests (all types, kind filtering, service option validation, pagination, pay sort, messaging authorisation, identity sync, persistence) via `npm test`.
- End-to-end: Playwright flow against real IdentityHub using the disposable fixture in `test/` (see README).
- Manual UX checks: keyboard-only posting, empty states, narrow viewport.
