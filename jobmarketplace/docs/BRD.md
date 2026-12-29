# Worklane — Business Requirements Document (BRD)

Version 1.0 · Status: Draft for approval

## 1. Purpose and vision

Worklane is a containerized marketplace that connects people who need work done with people who can do it. It covers two sides of one community:

1. **Work marketplace** — posters publish one-off tasks, small/medium/large contracts, full-time, part-time, temporary and internship roles. Workers browse and message posters.
2. **Service marketplace** — individuals and small businesses advertise services (gardening, home renovation, plumbing, electrical, cleaning, etc.). Customers browse, compare and request quotes.

Every interaction ends in a private, in-platform conversation. Worklane does not handle payments or contracts in v1.

## 2. Business objectives

| # | Objective | Success measure (first 6 months) |
|---|-----------|----------------------------------|
| O1 | Reach liquidity in the launch region | ≥ 200 active listings, ≥ 30% of listings receive a message within 7 days |
| O2 | Build trust | 100% of posting/messaging members are identity-verified adults; < 1% of listings reported |
| O3 | Low friction posting | Median time to publish a listing < 4 minutes |
| O4 | Reusable, configurable product | New job/service types or fields added by editing `content.json` only |
| O5 | Cheap to operate | Runs as two containers on one host |

## 3. Stakeholders and personas

| Persona | Goal | Pain today |
|---------|------|------------|
| **Seeker** (freelancer, job hunter) | Find paid tasks/jobs that fit skills and schedule | Scattered boards, no direct contact |
| **Poster** (person, business) | Get a task or role filled quickly | Low-quality applicants, spam |
| **Service provider** (tradesperson, small business) | Advertise services and win local customers | Pay-per-lead platforms, no own channel |
| **Customer** (homeowner, small business) | Find a trustworthy local pro and get a quote | Unclear pricing, unverified providers |
| **Operator** (site admin) | Keep marketplace safe | Fake accounts, abuse |

## 4. Scope

### In scope (v1)
- Account signup/login via IdentityHub (email verification, passkey, photo-ID + selfie review by operator, MFA, device management, recovery).
- Work postings of 8 types and **Service listings** (type `service`, with provider type Individual / Small business).
- Browse, search, filter (type, category, work arrangement / where the work happens), pay/rate sort, pagination.
- Saved listings (per browser).
- Private messaging between a listing owner and one interested member, unread counts, closed-listing read-only threads.
- Create, edit and close own listings; optional image.
- Operator tools: ID review, block/release/terminate members; blocked members' listings and conversations are hidden.
- Configurable content schema (fields, options, limits) without code changes.
- Containerized deployment (Docker Compose).

### Out of scope (v1) — candidate roadmap
- Payments/escrow, contracts, invoicing.
- Ratings and reviews, provider portfolios.
- Booking calendar and availability slots.
- Email notifications for new messages; mobile apps.
- Cross-device saved listings.
- Listing reporting workflow (operators moderate through member actions only).

## 5. Functional requirements

Priority: **M** = must, **S** = should.

### 5.1 Accounts and trust
| ID | Requirement | P |
|----|-------------|---|
| FR-1 | Visitors can browse and search listings without an account. | M |
| FR-2 | Posting, messaging and profile require a signed-in, operator-approved adult member. | M |
| FR-3 | Signup requires verified email, passkey enrolment, and photo-ID/selfie evidence that is never shown publicly. | M |
| FR-4 | Operators approve/reject identity submissions and can block, release or permanently terminate members. | M |
| FR-5 | Members manage devices, MFA and recovery codes. | S |

### 5.2 Work postings
| ID | Requirement | P |
|----|-------------|---|
| FR-10 | A poster can publish a listing of any of the 8 work types with title, company, category, location, arrangement, description, skills, pay range/basis, duration and deadline. | M |
| FR-11 | Pay validation: non-negative, max ≥ min; deadline is a real date. | M |
| FR-12 | Posters can edit and close their own listings; closed listings leave search. | M |

### 5.3 Service listings (new)
| ID | Requirement | P |
|----|-------------|---|
| FR-20 | An individual or small business can publish a **service listing**: headline, business/provider name, provider type, service category, service area, where the work happens (customer's location / own premises / remote), description, services offered, credentials (licences, insurance), years of experience, rate range, pricing basis (hourly, fixed, daily, per visit, quote on request), availability, available-until date. | M |
| FR-21 | Service categories include garden & landscaping, home renovation, plumbing, electrical, cleaning, painting & decorating, carpentry, roofing, moving & delivery, handyman, appliance repair, pet & child care, lessons & tutoring, other. Categories are configurable. | M |
| FR-22 | Customers browse services on a dedicated "Hire a service" page with its own filters (service type, category, where the work happens) and see "Quote on request" when no rate is given. | M |
| FR-23 | Customers can message the provider from the listing ("Request a quote"). | M |
| FR-24 | Providers can edit and close service listings from the same "My listings" page as job postings. | M |
| FR-25 | A single member can hold both work postings and service listings. | M |
| FR-26 | Profile-level provider pages, reviews, and booking | S (roadmap) |

### 5.4 Discovery
| ID | Requirement | P |
|----|-------------|---|
| FR-30 | Free-text search across all listing fields; location contains-match. | M |
| FR-31 | Results are separated by *kind* (work vs services) so a hirer is never shown jobs and vice versa. | M |
| FR-32 | Sort newest or highest pay/rate (server-side before pagination); 60 results per page with "Load more". | M |
| FR-33 | Save/unsave listings. | S |

### 5.5 Messaging
| ID | Requirement | P |
|----|-------------|---|
| FR-40 | A member can start a conversation with a listing owner; one thread per (listing, member). | M |
| FR-41 | Only participants can read or write; strangers are rejected. | M |
| FR-42 | Unread counts; threads on closed listings are read-only. | M |

## 6. Non-functional requirements
- **Security:** passkey-based auth; Host/Origin validation; JSON-only API; read-only containers, dropped capabilities, no-new-privileges; identity secrets are unreachable from the web container.
- **Privacy:** ID evidence only in IdentityHub; profile fields private; listing fields public.
- **Reliability:** persisted SQLite volumes; health checks; transactional identity event sync.
- **Accessibility:** labelled controls, keyboard operation, ARIA live toasts and dialog semantics.
- **Performance:** listing page responds < 300 ms at 10k listings (in-memory filtering; revisit with indexed search above that).
- **Operability:** configuration only through environment variables and `content.json`.

## 7. Assumptions, risks and open questions

| Risk / question | Mitigation |
|-----------------|-----------|
| Service quality and fraud with no reviews | Mandatory ID verification now; ratings in the roadmap |
| Providers expect licences to be verified | v1 displays self-declared credentials with a disclaimer; verification is a roadmap item |
| Off-platform payment disputes | Terms of use state Worklane is not party to agreements |
| Email provider required for signup | Documented SMTP configuration; signup hidden when unconfigured |
| In-memory filtering limits scale | Move to indexed queries if listings exceed ~10k |

Open for stakeholder decision: monetisation (listing fees, featured listings, subscriptions), launch region and currency defaults, whether providers need a public profile page before launch.

## 8. Acceptance criteria (summary)
1. A signed-in member can publish a service listing in a single form and see it under "Hire a service", but not under "Find work".
2. Searching "garden" on the services page returns the garden service; the same search on "Find work" does not.
3. A customer can send a quote request; the provider sees it in Messages with unread count; a stranger cannot read it.
4. Closing a listing removes it from search and makes its thread read-only.
5. Invalid category/pay/deadline values are rejected with a clear message.
