# Business Requirements Document: Business Directory

## 1. Purpose
A containerized web directory where businesses of a specific type (dentists, veterinarians, lawyers, …) advertise and show information. Visitors browse; signed-in users ask questions, leave reviews and message businesses. Business owners answer publicly and privately.

## 2. Scope
In scope: public browse/search, business profile pages, per-business discussion (questions, reviews, replies), private messaging, two account roles, operator moderation, Docker Compose deployment.
Out of scope: payments, bookings, ads ranking, maps/geocoding, cross-site SSO, automated identity verification.

## 3. Users and roles
| Role | How obtained | Capabilities |
| --- | --- | --- |
| Guest | none | Browse, search, read profiles and discussions. Cannot post or message. |
| Regular user | Chosen at signup | Ask questions, leave one review per business, reply in own threads, message owners, delete own posts. |
| Business owner | Chosen at signup | Everything a user can do on other businesses, plus create/edit/close/delete own listings, reply publicly to questions and reviews, answer messages. Cannot review own business. |
| Operator | IdentityHub enrollment | Approve/reject signups, block/release/terminate members, delete any discussion entry. |

The role is fixed at registration and enforced server-side; it is never taken from the browser after approval.

## 4. Functional requirements
| ID | Requirement |
| --- | --- |
| FR-1 | Signup, login, MFA, recovery and account erasure use the supplied IdentityHub (email code, passkey, selfie/ID review by operator). |
| FR-2 | Signup collects display name and role (owner or user). |
| FR-3 | Owners publish a business with fields defined in `content.json` (name, category, city, address, phone, email, website, hours, description) and an optional photo. Categories are configurable. |
| FR-4 | Visitors search by text, category and city and sort by newest/rating/reviews, with pagination. |
| FR-5 | Each business page has a discussion with two post kinds: question, and review (1–5 stars). One review per user per business. |
| FR-6 | Only the business owner or the original author can reply to an entry. |
| FR-7 | Posting, replying and messaging require a signed-in, approved, non-blocked account. |
| FR-8 | Signed-in users start a private conversation with a business owner from the business page; both sides see an inbox with unread counts. |
| FR-9 | Authors delete their own entries; operators delete any entry. |
| FR-10 | Blocked/terminated/erased accounts disappear from discussions and messaging; erasure removes their content. |
| FR-11 | Per-action hourly rate limits and repeated-text detection (IdentityHub). |

## 5. Non-functional requirements
- Security: IdentityHub reachable only over a private Unix socket; Host/Origin checks on every write; CSP, no inline scripts; all user text escaped; photos re-encoded to JPEG.
- Deployment: `docker compose up` brings up web + identity services, read-only containers, persistent volumes.
- Storage: SQLite by default; Postgres + object storage (Azure/AWS/Supabase) via content configuration.
- Node 24; no hosted identity provider required. Email delivery (SMTP/SES) required for signup.

## 6. Reuse decisions
- `identityhub` copied unchanged from the supplied project.
- Content library from `carsales/content`, **upgraded**: discussion module (questions/reviews/replies), `longtext` field type (2000 chars), single listing/own listings/ratings summary, `setBlocked`, English error messages. All previous API methods keep their signatures.

## 7. Acceptance criteria
1. Guest can browse/search and read discussions but any write returns 401.
2. A user can post a question and a review; a second review is rejected.
3. The owner can reply; another user cannot.
4. A user cannot create a listing; an owner can.
5. User and owner exchange messages; a third user cannot read the thread.
6. Blocking an account hides its posts; erasing removes them.
7. `docker compose up` yields a working site on `http://localhost:3000` with operator enrollment and signup.

## 8. Risks
- Signup needs working email and WebAuthn (HTTPS or localhost) and manual operator approval; heavy for casual users. Mitigation: documented dev mail sink.
- Social login is wired but depends on provider registration (untested against real providers).
