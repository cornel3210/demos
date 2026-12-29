# Tutorly: Business Requirements Document

**Version:** 1.0  
**Date:** December 27, 2026  
**Status:** Approved launch baseline; implementation in progress  
**Working product name:** Tutorly; final brand is not yet selected  
**Audience:** Product owner, engineering, design, operations, support, and administrators

## 1. Executive summary

Tutorly is a tutoring marketplace connecting learners with suitable tutors by subject, specialty, exam, curriculum, class, learning level, delivery format, location, availability, price, and credentials.

The site supports three account types:

1. **Learner/customer:** Finds tutors, requests and manages lessons, and reviews completed tutoring.
2. **Tutor:** Applies to teach, maintains a profile and teaching offers, manages availability, and delivers lessons.
3. **Administrator:** Approves tutors, verifies claimed credentials, operates the marketplace, and handles account and service issues.

The initial release should complete the actual learning-service workflow, not merely display a directory: account creation, tutor onboarding, discovery, lesson requests, acceptance or decline, cancellation, completion, and eligible reviews.

Paid tutor memberships, platform-managed payments, automated recurring lessons, and dedicated parent/child accounts are subsequent phases. They require business and operational decisions beyond the initial directory-and-booking model.

## 2. Business problem and opportunity

Learners struggle to judge whether a tutor teaches their specific material, works at the right level, fits their budget, and has credible qualifications. Tutors struggle to present differentiated expertise and receive relevant requests. Administrators need control over marketplace quality without exposing unnecessary account information or manually coordinating every lesson.

The product must:

- Reduce the time between a learning need and a suitable tutor.
- Make suitability, total lesson price, and qualification evidence understandable.
- Give tutors an efficient way to publish multiple distinct teaching services.
- Turn discovery into trackable lesson requests and repeat engagement.
- Protect accounts and private learner information.
- Establish a foundation for trustworthy reviews and future monetization.

## 3. Objectives and success measures

Targets below are proposed pilot goals, not claims about an existing marketplace. Establish a baseline during the first pilot and adjust targets based on supply, geography, and user feedback.

| Objective | Measure | Proposed pilot target |
|---|---|---|
| Relevant discovery | Median time from search to first suitable tutor profile | Under 3 minutes in populated categories |
| Successful matches | Search sessions that result in a lesson request | At least 10% |
| Responsive supply | Requests answered within 24 hours | At least 80% |
| Useful service | Accepted requests subsequently completed | At least 85%, excluding agreed cancellations |
| Repeat learning | Learners requesting another lesson within 30 days of completion | At least 30% |
| Quality onboarding | Complete tutor applications reviewed within 2 business days | At least 90% |
| Account reliability | Verification and reset emails successfully handed to the mail provider | At least 99% |
| Discovery reliability | Search API response time under expected pilot load | 95th percentile under 1 second |

Track the funnel separately by subject, level, location, format, and acquisition source. Report cancellations, declines, no-shows, support reports, and credential-review turnaround. Do not optimize solely for registrations or inflated profile counts.

## 4. Product principles

- **Fit before popularity:** Show relevant teaching offers rather than a generic list of tutors.
- **Transparent trust:** Distinguish self-reported qualifications from reviewed evidence.
- **Clear prices:** Display the currency, hourly rate, duration, and total price.
- **User control:** Explain request and cancellation states; never silently accept or reschedule a lesson.
- **Private by default:** Public profiles do not reveal account emails, phone numbers, exact addresses, or private learner information.
- **Operational simplicity:** Prefer a complete, maintainable launch workflow to unfinished payment or subscription features.
- **Accessible and responsive:** Core journeys work on mobile, keyboard-only navigation, and assistive technology.
- **Honest demonstrations:** Sample profiles are labeled and cannot receive real lesson requests.

## 5. Assumptions and proposed decisions

| Topic | Proposed initial decision | Reason / later extension |
|---|---|---|
| Meaning of tutor subscription | A tutor registers and publishes one or more teaching offers | Paid membership is a separate commercial capability |
| Initial geography | Romania | Approved by the product owner |
| Currency | RON | Multi-currency and conversion belong to the payments phase |
| Launch age policy | Account holders must be 18 or older; adults may request tutoring for a dependent without creating a child account | Dedicated minor accounts require explicit guardian consent and safeguarding workflows |
| Roles | One role per account at launch; learner and tutor are selectable at registration | Administrators are provisioned privately; later allow controlled multi-role accounts |
| Tutor approval | Human review before public visibility | Reduces misleading or incomplete listings |
| Credential verification | Evidence-reviewed, explicit administrator decision | Profile approval alone does not verify credentials |
| Booking model | Request-to-book, not immediate booking | Tutor confirmation is necessary before commitment |
| Payment at launch | No platform checkout, charges, escrow, or payouts | Validate demand before introducing payment operations |
| Lesson delivery | Tutor and learner use private booking messages and optionally join an embedded Daily or self-hosted Jitsi classroom | One provider per deployment; no provider account required for participants |
| Refunds | Not applicable to platform transactions in launch release | Must be defined before paid checkout launches |
| Search ranking | Relevance first; disclosed, deterministic tie-breaking | No undisclosed sponsored placement |
| Existing account-module reuse | Tutorly-only adaptation of IdentityHub v1 from `intalniri\identityhub` | Local email/password with administrator TOTP; no ID or selfie collection |

An implementation must not silently introduce paid subscriptions, checkout, child accounts, or public contact sharing. These are material scope changes.

## 6. Users, permissions, and ownership

### 6.1 Learner/customer

A learner may browse approved tutors without signing in. A verified, active learner account is required to submit a lesson request, send private booking messages, save tutors, or submit an eligible review.

Learners own their account, saved tutors, lesson requests, private messages, and reviews. They cannot inspect another learner's requests or account details.

### 6.2 Tutor

A tutor may maintain their own profile, qualifications, teaching offers, and availability. A verified account and approved public profile are required to receive new requests.

Tutors may inspect and respond only to their own requests. They cannot self-approve profiles, self-verify qualifications, alter learner reviews, or change the agreed price of an existing request.

### 6.3 Administrator

Administrators review tutor applications and credential evidence, moderate reports, suspend or restore accounts, and inspect booking records when needed for support.

Administrative actions require an authenticated administrator, step-up authentication for sensitive actions, a reason where appropriate, and an audit trail. Administrators cannot view passwords or impersonate users without an explicit, separately designed support capability.

### 6.4 Permission summary

| Capability | Visitor | Learner | Tutor | Administrator |
|---|---|---|---|---|
| Search and view approved public profiles | Yes | Yes | Yes | Yes |
| Register learner or tutor account | Yes | Not applicable | Not applicable | Not applicable |
| Save tutors and request lessons | No | Own account | No at launch | No as administrator |
| Manage tutor profile and offers | No | No | Own account | Review/moderate |
| Accept or decline requests | No | No | Own requests | Support intervention only |
| Cancel lessons | No | Own requests | Own requests | Audited intervention |
| Send booking messages | No | Own bookings | Own bookings | Restricted support access |
| Review a completed lesson | No | Eligible own booking | No | Moderate, not fabricate |
| Review profiles / verify credentials | No | No | No | Yes |
| Suspend accounts / inspect audit records | No | No | No | Yes |

Enforce permissions on the server for every operation; hiding a UI control is insufficient.

## 7. Release strategy and scope

### 7.1 Launch release: complete discovery and lesson coordination

**Required before launch**

- Secure learner, tutor, and administrator accounts.
- Email verification, password reset, sign-in, sign-out, and session management.
- Administrator MFA and protected administrator provisioning.
- Tutor application, profile review, qualification claims, and private credential evidence.
- Multiple teaching offers per tutor.
- Search, combined filters, meaningful sorting, pagination, and shareable search URLs.
- Tutor profiles with rates, specialties, levels, delivery formats, and available times.
- Saved tutors.
- Tutor availability, time-zone-aware lesson requests, and acceptance conflict checks.
- Lesson lifecycle, private booking messages, and transactional notifications.
- Booking-linked reviews and basic reporting/moderation.
- Account settings, deactivation/deletion requests, and basic data export.
- Administrator dashboard, review queues, account controls, support tools, and audit log.
- Responsive, accessible UI; operational logging, backups, and automated tests.

**Not included in the launch release**

- Payment collection, payouts, commissions, escrow, tax calculation, or refunds.
- Paid tutor memberships and featured placement.
- Whiteboards, recording, or AI tutoring.
- Child logins, guardian-linked accounts, school organizations, or corporate purchasers.
- Automatic recurring booking, lesson packages, or prepaid credits.
- Native mobile apps, multi-currency checkout, and automated credential-provider integrations.

### 7.2 Phase 2: commercial marketplace

- Payment-provider checkout and tutor payout onboarding.
- Platform commission or subscription model with published fees.
- Cancellation charges, refunds, disputes, chargebacks, and payout holds.
- Lesson packages and recurring-booking proposals.
- Calendar integrations and reminders.
- Paid tutor plans only after plan entitlements and billing rules are approved.

### 7.3 Phase 3: learning ecosystem

- Guardian-managed dependents and age-specific safeguarding.
- Learning goals, lesson notes, assignments, and progress tracking.
- Schools, organizations, group sessions, and multiple learners per lesson.
- Additional classroom tools and learning-resource sharing.
- Additional markets, languages, and currencies.

## 8. Functional requirements

Priority **Launch** means a release gate. **Phase 2** and **Phase 3** are explicitly deferred, not partially promised launch functionality.

### 8.1 Accounts and authentication

| ID | Requirement | Priority |
|---|---|---|
| ACC-01 | Register using name, email, password, learner/tutor role, and required consent/age confirmation | Launch |
| ACC-02 | Normalize emails; prevent duplicate accounts without exposing account existence in registration/reset responses | Launch |
| ACC-03 | Verify email using a single-use, expiring token; provide resend with rate limits | Launch |
| ACC-04 | Require verification before private marketplace actions | Launch |
| ACC-05 | Sign in with generic credential errors, throttling, and secure session creation | Launch |
| ACC-06 | Sign out of the current session and provide sign-out-all-devices | Launch |
| ACC-07 | Reset passwords with single-use expiring links; invalidate existing sessions after reset | Launch |
| ACC-08 | Change passwords and emails only after reauthentication; verify the new email before replacing the old one | Launch |
| ACC-09 | Require MFA for administrators, with recovery procedures and rate-limited challenges | Launch |
| ACC-10 | Provide account settings and current session visibility without exposing session secrets | Launch |
| ACC-11 | Support account deactivation and deletion requests with published retention rules | Launch |
| ACC-12 | Offer optional MFA to learners and tutors | Phase 2 |
| ACC-13 | Support social login/passkeys through maintained identity integrations | Phase 2 |

Passwords must support long passphrases, permit password managers and paste, and never be stored or logged in plaintext. Password-strength feedback is advisory; server-side policy is authoritative.

### 8.2 Tutor onboarding and teaching offers

| ID | Requirement | Priority |
|---|---|---|
| TUT-01 | Tutor completes a profile with headline, biography, general location, time zone, experience, and qualification claims | Launch |
| TUT-02 | Provide draft, submitted, approved, changes-requested/rejected, and suspended visibility states | Launch |
| TUT-03 | Require at least one valid offer and a complete profile before submission | Launch |
| TUT-04 | Create multiple offers with subject, specialty, exam, curriculum, class, level, format, price, and duration | Launch |
| TUT-05 | Allow editing, pausing, and archiving offers without destroying historical bookings | Launch |
| TUT-06 | Submit qualification evidence privately; show evidence-review status and administrator feedback | Launch |
| TUT-07 | Display a verification badge only for specific approved qualification claims | Launch |
| TUT-08 | Re-review material identity/qualification changes; revoke verification for changed claims | Launch |
| TUT-09 | Tutor dashboard shows profile status, offers, pending requests, upcoming lessons, and review summaries | Launch |
| TUT-10 | Tutor may pause new requests while preserving existing commitments | Launch |
| TUT-11 | Show tutor response-time information only when enough genuine activity exists | Phase 2 |
| TUT-12 | Support paid tutor subscriptions with explicit entitlements, cancellation, and billing states | Phase 2 |

Supported offer categories should be managed consistently, rather than relying entirely on free-text differences such as "Math" versus "Mathematics." Allow specialty detail without making every new phrase an administrator task.

### 8.3 Discovery and tutor evaluation

| ID | Requirement | Priority |
|---|---|---|
| SEA-01 | Search by tutor name, subject, specialty, exam, curriculum, or class | Launch |
| SEA-02 | Combine filters for learning level, rate range, delivery format, general location, and verified qualifications | Launch |
| SEA-03 | Filter by availability window using the learner's time zone | Launch |
| SEA-04 | Sort by relevance, price ascending/descending, and eligible review rating | Launch |
| SEA-05 | Show active offers only from approved, verified-email, non-suspended tutors | Launch |
| SEA-06 | Show matching offer price, duration, currency, level, and format on result cards | Launch |
| SEA-07 | Avoid duplicate cards for the same tutor; clearly identify the matching offer | Launch |
| SEA-08 | Preserve filter state in shareable URLs and across profile navigation | Launch |
| SEA-09 | Provide pagination, loading, error, and no-results states | Launch |
| SEA-10 | Allow verified learners to save and remove tutors from a private favorites list | Launch |
| SEA-11 | Show profile biography, relevant offers, qualification status, experience, availability, and genuine reviews | Launch |
| SEA-12 | Introduce travel-radius search and maps without exposing private addresses | Phase 2 |

**Search rules**

- All selected filters apply together.
- Price filters match the qualifying offer, not another cheaper offer from the same tutor.
- Text search includes offer details; exam-only searches must find suitable exam offers.
- "Verified" means evidence reviewed by the platform, not simply email verified.
- Ratings display review count; no review history appears as "New tutor," not a manufactured score.
- No-results pages suggest relaxing a particular filter, never pretend there are matching tutors.
- Sponsored ranking, if introduced later, must be labeled and must not bypass requested filters.

### 8.4 Availability, requests, and lessons

| ID | Requirement | Priority |
|---|---|---|
| LES-01 | Tutors publish weekly availability and date-specific exceptions | Launch |
| LES-02 | Store and compare lesson timestamps consistently; display in each participant's selected time zone | Launch |
| LES-03 | A learner selects an active offer, available start time, delivery format, and learning-goal message | Launch |
| LES-04 | Show the full request summary before submission, including total price and duration | Launch |
| LES-05 | Snapshot offer details and price into the booking; later offer edits do not change the request | Launch |
| LES-06 | Tutor accepts or declines with optional explanation; requester receives a notification | Launch |
| LES-07 | Acceptance rechecks availability and overlaps atomically for both participants | Launch |
| LES-08 | Learner may withdraw a pending request; either participant may cancel an accepted lesson with a reason | Launch |
| LES-09 | Expire unanswered requests at the configured response deadline or before the requested start | Launch |
| LES-10 | Allow rescheduling by proposing a new time; keep the original commitment until both agree | Launch |
| LES-11 | Mark completed lessons only after the scheduled end; give learners a way to report non-delivery | Launch |
| LES-12 | Prevent duplicate requests from accidental repeated submission | Launch |
| LES-13 | Maintain history of lifecycle changes, cancellations, and reschedule decisions | Launch |
| LES-14 | Support recurring proposals and lesson packages with explicit acceptance | Phase 2 |

**Initial scheduling defaults:** 60-minute lessons, configurable durations; at least 12 hours' request lead time; 24-hour tutor response deadline, never extending beyond the lesson start. These are proposed pilot defaults and must be configurable.

No platform payment is implied by an accepted launch booking. The confirmation must explicitly state that the platform does not collect payment in this release.

### 8.5 Communication and notifications

| ID | Requirement | Priority |
|---|---|---|
| COM-01 | Provide a private, text-only conversation attached to each booking | Launch |
| COM-02 | Restrict conversation access to participants and authorized support staff | Launch |
| COM-03 | Send verification, reset, request, response, cancellation, reschedule, and completion notifications | Launch |
| COM-04 | Provide an in-app notification list and transactional email | Launch |
| COM-05 | Allow optional notification preferences without disabling essential account-security messages | Launch |
| COM-06 | Send reminders using the recipient's time zone and avoid duplicates | Launch |
| COM-07 | Provide visible email-delivery failure handling and safe retry | Launch |
| COM-08 | Allow users to report abusive messages and restrict further interaction | Launch |
| COM-09 | Add attachments only with size limits, private access, malware controls, and retention rules | Phase 2 |

Email should link to private application records rather than include sensitive lesson messages or credential documents.

### 8.6 Reviews, reports, and trust

| ID | Requirement | Priority |
|---|---|---|
| TRU-01 | Only a learner associated with a completed booking may submit one review for that booking | Launch |
| TRU-02 | Review includes a 1-5 rating and optional written feedback; display genuine review count | Launch |
| TRU-03 | Reject self-review, duplicate review, and reviews for cancelled or declined lessons | Launch |
| TRU-04 | Allow review editing within a defined window; preserve moderation history | Launch |
| TRU-05 | Allow reporting profiles, bookings, messages, and reviews with a reason | Launch |
| TRU-06 | Administrators may hide violating content with a reason, not rewrite a user's review | Launch |
| TRU-07 | Tutor may post one public response to an eligible review | Phase 2 |
| TRU-08 | Provide transparent appeal and support contact routes | Launch |

Profile approval, qualification verification, identity verification, and background screening are distinct claims. The site must not present one as proof of the others.

### 8.7 Administrator operations

| ID | Requirement | Priority |
|---|---|---|
| ADM-01 | Dashboard shows pending applications, credential evidence, reports, and operational exceptions | Launch |
| ADM-02 | Review tutor applications with approve, request changes, and reject actions | Launch |
| ADM-03 | Review individual credential claims and record evidence, decision, reason, and reviewer | Launch |
| ADM-04 | Suspend and restore accounts with a reason; revoke sessions immediately upon suspension | Launch |
| ADM-05 | Remove suspended tutors from discovery and prevent new requests | Launch |
| ADM-06 | Show existing lessons affected by suspension and support notifying/cancelling them | Launch |
| ADM-07 | Search users and bookings with restricted access to private fields | Launch |
| ADM-08 | Moderate reports and record actions, outcomes, and appeals | Launch |
| ADM-09 | Audit sensitive changes with actor, target, action, time, and reason | Launch |
| ADM-10 | Manage controlled categories and marketplace scheduling settings | Launch |
| ADM-11 | Prevent deleting or suspending the last active administrator | Launch |
| ADM-12 | Export basic marketplace metrics without exporting unnecessary personal data | Launch |
| ADM-13 | Split administrator privileges into reviewer, support, and owner permissions | Phase 2 |

## 9. End-to-end usage workflows

### WF-01: Visitor becomes a verified learner

1. Visitor searches without signing in and opens a tutor profile.
2. Visitor chooses to save a tutor or request a lesson.
3. Site asks the visitor to register or sign in, preserving the intended tutor and offer.
4. Visitor chooses learner role, enters account details, and confirms applicable consent/age requirements.
5. Site sends a verification email and provides resend and change-email recovery paths.
6. Learner follows the valid verification link and signs in.
7. Site returns the learner to the preserved action.

**Exceptions:** Existing email receives a non-enumerating response; expired links offer resend; unsuccessful email delivery is retryable; unverified accounts cannot perform private actions.

### WF-02: Tutor applies and becomes discoverable

1. Tutor registers and verifies their email.
2. Tutor writes a profile and selects a general location and time zone.
3. Tutor adds at least one teaching offer, qualification claims, and availability.
4. Tutor optionally submits qualification evidence for verification.
5. Tutor previews and submits the application.
6. Administrator reviews profile completeness and acceptability.
7. Administrator approves, requests changes, or rejects with actionable feedback.
8. Approved tutor and active offers appear in matching searches.
9. Qualification badges appear only after separate evidence approval.

**Exceptions:** Incomplete applications remain drafts; rejected tutors may correct and resubmit; evidence remains private; suspended tutors cannot republish themselves.

### WF-03: Learner finds a suitable offer

1. Learner searches, for example, "SAT maths."
2. Learner combines high-school level, online delivery, an hourly-price range, and an available-time window.
3. Results show matching offers and explain qualification status.
4. Learner compares profiles, saves candidates, and reads genuine reviews.
5. Learner selects the intended offer and available slot.

**Exceptions:** No results show filter-relaxation suggestions; inactive offers disappear from results; stale profile links explain unavailability without exposing moderation details.

### WF-04: Learner requests a lesson

1. Verified learner chooses an offer, time, duration/format supported by that offer, and learning-goal message.
2. Site displays local time, tutor time where useful, total lesson price, and no-platform-payment notice.
3. Learner confirms.
4. Server validates role, ownership, tutor eligibility, offer activity, lead time, and availability.
5. Server creates one pending request with a price/detail snapshot.
6. Tutor and learner receive notifications; booking conversation becomes available.

**Exceptions:** Repeated submission returns the existing result rather than creating duplicates; unavailable or past slots are rejected with a recoverable message; sample tutors cannot receive requests.

### WF-05: Tutor responds

1. Tutor opens pending requests and reviews goals, offer, and time.
2. Tutor accepts or declines.
3. On acceptance, server rechecks conflicts and availability inside the booking operation.
4. An accepted lesson appears in both dashboards and receives reminders.
5. A declined request displays the reason where provided and offers the learner alternative discovery.

**Exceptions:** Two tutors or requests cannot create overlapping accepted commitments for a learner; two concurrent accepts cannot double-book a tutor; unanswered requests expire.

### WF-06: Lesson is rescheduled or cancelled

1. Either participant proposes a new available time or requests cancellation.
2. A reschedule proposal leaves the original accepted time intact.
3. Other participant accepts or declines the proposal.
4. Accepted reschedules recheck availability and conflicts, then notify both parties.
5. Cancellation records initiator and reason, releases the slot, and notifies the other participant.

**Exceptions:** A late acceptance of an expired proposal fails safely; cancelled lessons cannot be completed or reviewed; no refund or cancellation charge is created in the launch release.

### WF-07: Lesson completes and learner reviews

1. After the scheduled end, tutor records completion.
2. Learner receives completion notification and can confirm, report non-delivery, or submit an eligible review.
3. One review per completed booking contributes to visible rating and review count.
4. Reported completion is flagged for support; disputed lessons cannot create misleading public feedback until resolved.
5. Learner may request another lesson using the tutor's current offer and price.

### WF-08: Password recovery and account compromise response

1. User requests a password-reset email.
2. Site always returns the same general response.
3. Existing eligible account receives an expiring single-use link.
4. User chooses a compliant new password.
5. Server consumes the token atomically and invalidates all prior sessions and reset tokens.
6. User signs in again; security notification is sent.

**Exceptions:** Used/expired links fail; suspended accounts remain suspended; resetting a password does not bypass administrator MFA.

### WF-09: Administrator handles a qualification claim

1. Administrator opens a pending claim and private evidence.
2. Administrator verifies whether the evidence supports the specific claim.
3. Administrator approves, requests clarification, or rejects with a reason.
4. Decision is audited and the tutor is notified.
5. Only an approved unchanged claim receives a public verification indicator.

**Exceptions:** Unreadable or unverifiable evidence does not earn a badge; replacing a verified claim or its evidence returns it to review.

### WF-10: Administrator suspends an abusive account

1. Administrator investigates a report using only necessary account and booking records.
2. Administrator records a suspension reason.
3. Server revokes account sessions and blocks restricted actions immediately.
4. Tutor profile, if applicable, is removed from public discovery.
5. Administrator reviews future accepted lessons and notifies affected participants.
6. User may appeal; restoration is separately audited.

### WF-11: Account deactivation or deletion

1. User reauthenticates and requests deactivation or deletion.
2. Site explains consequences for upcoming lessons, reviews, and retained records.
3. User resolves or cancels upcoming commitments, with support assistance if needed.
4. Account access and public visibility are removed.
5. Personal data is deleted or anonymized according to approved retention policy.
6. Necessary audit/support records are retained only for the published purpose and duration.

### WF-12: Tutor membership subscription, deferred

1. Tutor reviews plans, prices, entitlements, billing interval, and cancellation terms.
2. Tutor subscribes through the payment provider.
3. Provider confirmation, not a browser redirect, determines subscription activation.
4. Entitlements apply consistently to offers and visibility.
5. Failed renewal enters a defined grace period; tutor receives recovery notices.
6. Cancellation prevents future renewal; agreed benefits remain until the paid period ends.
7. Downgrade never destroys existing lesson history or accepted commitments.

This workflow is not implemented until commercial terms and provider selection are approved.

## 10. State models and core business rules

### 10.1 Account states

`Unverified -> Active -> Deactivated / Suspended -> Restored or Deletion pending -> Anonymized/deleted`

Verification and suspension are independent: email verification cannot restore a suspended account. Administrator role is never accepted from public registration or profile-update input.

### 10.2 Tutor profile states

`Draft -> Submitted -> Approved / Changes requested / Rejected`

`Changes requested / Rejected -> Draft -> Submitted`

An approved profile may be paused by its owner or hidden by moderation. Material qualification changes require re-review. Historical bookings remain accessible to authorized participants.

### 10.3 Qualification states

`Self-reported -> Submitted -> Verified / Clarification requested / Rejected`

`Verified -> Changed or expired -> Review required`

A profile's overall approval does not automatically change qualification states.

### 10.4 Booking states

| Current state | Allowed next state | Authorized actor / condition |
|---|---|---|
| Pending | Accepted | Assigned tutor; no scheduling conflict |
| Pending | Declined | Assigned tutor |
| Pending | Withdrawn | Requesting learner |
| Pending | Expired | System; response deadline reached |
| Accepted | Cancelled | Either participant or audited support action |
| Accepted | Completed | Assigned tutor after scheduled end |
| Completed | Disputed | Requesting learner within published reporting window |
| Disputed | Completed / Cancelled / Resolved non-delivery | Administrator with evidence and reason |

Rescheduling uses a separate proposal state: `Proposed -> Accepted / Declined / Withdrawn / Expired`. Accepting a proposal changes the booking time, not its identity or agreed price unless a new price is explicitly proposed and accepted.

Terminal states cannot be arbitrarily reopened. Support corrections require an explicit audited operation.

### 10.5 Pricing rules

- Store money in integer minor units and include currency.
- Show hourly rate and actual lesson total; a 90-minute lesson is not priced as a 60-minute lesson.
- Retain the submitted price and offer description in booking history.
- Prevent negative, non-finite, and unsupported rates or durations.
- Changes to an offer affect future requests only.
- The initial release does not represent external payment as collected or verified.

### 10.6 Scheduling rules

- Compare absolute instants; preserve named time zones for user display and recurring availability.
- Handle daylight-saving transitions explicitly; invalid local times are unavailable and ambiguous times are disambiguated.
- Accepted lessons block overlapping accepted lessons for both participants.
- Pending requests do not guarantee a reserved slot.
- Pausing offers or updating availability does not silently cancel accepted lessons.
- Availability exceptions override weekly rules.

## 11. Critical scenarios and required outcomes

| Scenario | Required outcome |
|---|---|
| A tutor tries to register as administrator | Reject unauthorized role; no privilege grant |
| An unverified learner requests a lesson | Block and provide verification recovery |
| User manipulates another booking's identifier | Deny without exposing private booking data |
| Tutor changes a verified qualification | Remove that claim's badge and require review |
| Tutor changes price after a request | Existing request retains agreed price |
| Learner searches SAT plus a price limit | Only offers meeting both conditions qualify |
| Tutor has multiple matching offers | One tutor card with a clearly identified matching offer |
| Two requests are accepted simultaneously | At most one conflicting lesson becomes accepted |
| Learner requests overlapping lessons with different tutors | Reject conflicting acceptance |
| Browser retries a request after a network failure | No duplicate booking |
| Tutor has no reviews | Display "New tutor"; no invented rating |
| Learner reviews a cancelled booking | Reject review |
| A user opens another user's message URL | Deny access |
| Password-reset token is reused | Reject; sessions remain invalidated |
| Account is suspended during an active session | Further protected actions fail immediately |
| Tutor pauses teaching | Stop new requests; preserve existing lessons |
| Tutor deletes an offer with booking history | Archive offer; preserve history |
| Availability crosses daylight-saving transition | Show correct, unambiguous local/absolute time |
| Mail provider fails | Preserve core operation and queue/retry required notice; surface delivery status |
| Profile includes scripts or malicious markup | Render safely; do not execute |
| Credential document URL is guessed | Deny unauthorized access |
| Sample profile receives a lesson request | Block; explain that it is demonstration data |
| Administrator suspends the last administrator | Reject operation |
| Learner reports a tutor-confirmed lesson as not delivered | Open a support dispute and prevent misleading review eligibility |
| A deleted account has necessary historical records | Anonymize personal fields according to retention policy |
| An automated client floods login/reset/search | Apply suitable rate limits without disclosing accounts |

## 12. User experience and information architecture

### Public area

- Home: clear value proposition, subject entry point, and search.
- Find tutors: combined filters, result count, sorting, and active filter chips.
- Tutor profile: introduction, matching offers, qualifications, reviews, and lesson-request entry point.
- How it works: learner and tutor journeys.
- Become a tutor: eligibility, onboarding steps, and profile-review expectations.
- Sign in, registration, verification, and recovery.
- Terms, privacy, cancellation/coordination policy, trust explanation, and support.

### Learner workspace

- Overview: pending requests, upcoming lessons, and next actions.
- My lessons: requests, accepted, past, cancelled, and disputed.
- Booking detail: timeline, agreed details, messages, and allowed actions.
- Saved tutors.
- Reviews and notifications.
- Account, time zone, sessions, and privacy controls.

### Tutor workspace

- Overview: application status, pending requests, and upcoming lessons.
- Profile and qualification evidence.
- Teaching offers.
- Availability and exceptions.
- Lesson requests and booking messages.
- Reviews and notifications.
- Account, time zone, sessions, and pause controls.

### Administrator workspace

- Operational overview.
- Tutor-application queue.
- Credential-review queue.
- Reports and support cases.
- Users and affected bookings.
- Categories and settings.
- Audit log and basic metrics.

Every primary flow must provide loading, empty, success, validation-error, expired-session, unavailable-resource, and recoverable network-failure states. Preserve unsent form input where possible without persisting sensitive information unnecessarily.

## 13. Account security and privacy requirements

These are product requirements supporting the requested account protection; implementation details may be fulfilled by a maintained identity provider or a reviewed local module.

### 13.1 Authentication and sessions

- Use maintained password hashing with an appropriate work factor and unique salt, or a managed identity provider.
- Use secure, HTTP-only session cookies; HTTPS in production; explicit expiry and server-side revocation.
- Protect state-changing operations against CSRF and validate request origin where applicable.
- Rotate sessions on authentication and sensitive account changes.
- Apply brute-force and abuse throttling to sign-in, registration, verification, reset, and MFA.
- Never expose verification/reset tokens in ordinary API responses, analytics, or application logs.
- Verification/reset tokens are random, stored securely, expiring, and consumed atomically once.
- Require reauthentication for password/email changes, destructive account operations, and sensitive administration.
- Provide administrator MFA recovery without creating a weaker password-only bypass.

### 13.2 Authorization and data handling

- Check both role and resource ownership on every private endpoint.
- Enforce suspended-account checks independently of an existing session.
- Use parameterized database operations and validated bounded input.
- Escape rendered user content; limit rich text and uploads deliberately.
- Apply a restrictive content-security policy and standard browser security headers.
- Do not store authentication secrets in browser local storage.
- Keep credential evidence private, access-controlled, and outside the public asset directory.
- Do not log passwords, session tokens, reset links, private messages, or credential-document content.
- Keep secrets out of source control and public configuration.
- Separate public tutor data from private account and support data.
- Record security-sensitive administrative actions without duplicating unnecessary personal data.

### 13.3 Privacy and age policy

- Explain what information becomes public before profile submission.
- Collect only the learner details needed to coordinate tutoring.
- Display general location publicly; exchange exact in-person arrangements privately.
- Publish retention and deletion rules before launch.
- Provide export and deletion-request paths appropriate to the launch market.
- Keep the launch age policy explicit; do not permit child accounts by accident.
- If dependent tutoring is supported, the adult account holder is the contracting/coordinating user; do not publish dependent names or details.
- Legal text and jurisdiction-specific obligations require product-owner review before a public launch.

### 13.4 Reuse of the referenced account module

The approved adaptation uses IdentityHub session rotation, device management, throttling and MFA replay protection inside Tutorly. Tutorly retains its own roles, adult confirmation, verification links, password recovery, database and keys. No dating-site accounts, passkey enrollment or identity review records are imported. Tutor qualification review remains separate.

## 14. Data and integration requirements

### 14.1 Principal records

| Record | Essential information |
|---|---|
| Account | ID, name, normalized email, role, verification/suspension status, time zone, consent records |
| Authentication records | Password hash or identity-provider reference, sessions, one-time tokens, MFA enrollment |
| Tutor profile | Headline, biography, general location, experience, onboarding/visibility states |
| Qualification claim | Claim type and text, private evidence reference, review state, reviewer, decision reason |
| Teaching offer | Tutor, subject, specialty, exam, curriculum, class, level, format, rate, currency, duration, active state |
| Availability | Tutor, weekly windows, time zone, exceptions |
| Saved tutor | Learner and tutor relationship |
| Booking | Participants, offer reference, agreed snapshot, time, duration, format, goals, lifecycle state |
| Reschedule proposal | Booking, proposed time/details, proposer, expiry, decision |
| Message | Booking, sender, text, timestamp, report/moderation state |
| Review | Completed booking, learner, tutor, rating, text, visibility state |
| Report / support case | Reporter, target, category, details, status, decisions |
| Notification | Recipient, type, record reference, delivery/read state |
| Audit event | Actor, action, target, timestamp, reason |

### 14.2 Integrations

- **Launch:** Transactional email provider; private credential-document storage; administrator MFA mechanism; optional video classrooms.
- **Classroom access:** Only the active tutor and learner on an accepted online booking can obtain room-specific access, from 10 minutes before start to 10 minutes after end. The tutor moderates. Recheck on rejoin and stop issuing access on cancellation, completion, suspension or schedule change. A new schedule gets its own room. Never infer attendance or completion from joining.
- **Classroom fallback:** If disabled or unavailable, retain private messaging and all scheduling workflows. Disclose the provider before joining and start with microphone and camera off.
- **Phase 2:** Payment/payout provider, external calendars, optional identity providers.
- **Phase 3:** Organizations and approved credential-verification services.

External-provider errors must not create false account, booking, or payment success. Use delivery retries and idempotent operations where applicable.

## 15. Non-functional requirements

| Area | Requirement |
|---|---|
| Accessibility | Target WCAG 2.2 AA for core journeys; keyboard support, labels, focus management, contrast, and understandable errors |
| Responsive UI | Support mobile, tablet, and desktop without horizontal overflow in core workflows |
| Performance | Paginated discovery; bounded queries; 95th-percentile search response under 1 second at the agreed pilot load |
| Availability | Proposed pilot target 99.5% monthly; define measurement and planned-maintenance treatment |
| Recovery | Daily tested backups; proposed recovery-point objective 24 hours and recovery-time objective 4 hours |
| Time correctness | Named time zones, consistent absolute-time storage, and daylight-saving tests |
| Reliability | Atomic critical transitions, idempotent repeated submission, and durable notification retry |
| Observability | Structured redacted logs, request correlation, error monitoring, mail failures, and administrative audit records |
| Maintainability | Documented setup/configuration, reproducible dependencies, and automated checks |
| Browser support | Current stable Chrome, Edge, Firefox, and Safari, including mobile Safari |
| Localization readiness | Currency/time-zone-aware formatting; avoid hard-coding display strings into business rules |
| Scalability | Start with a maintainable single service; choose data/storage appropriate to expected concurrent scheduling operations |

Availability and load targets must be validated against actual hosting and pilot expectations; they are not established by local tests alone.

## 16. Commercial model and later business rules

Candidate models:

1. **Commission per paid lesson:** Aligns platform income with successful matches; introduces payment, payout, dispute, and tax operations.
2. **Tutor subscription:** Predictable tutor cost; requires meaningful demand and transparent entitlements.
3. **Hybrid:** A free entry tier plus optional subscription or reduced commission; most complex to explain and operate.

**Recommendation:** Launch with free tutor enrollment and no platform payments, validate matching and repeat learning, then select one primary commercial model.

Before payments or paid memberships:

- Approve plan/fee amounts, billing interval, trial policy, grace periods, and cancellations.
- Define who contracts with whom and what the platform promises.
- Publish lesson cancellation, refund, no-show, and dispute rules.
- Define payout timing, provider eligibility, and chargeback responsibility.
- Enforce provider-confirmed financial state using verified, idempotent events.
- Separate payment states from lesson states.
- Never label a tutor "verified" solely because they paid.

## 17. Launch acceptance criteria

### Accounts

- Visitor can register as learner or tutor, verify email, sign in, sign out, and reset a password.
- Administrator cannot be created through public registration.
- Administrator MFA is enforced.
- Expired/used tokens fail; reset revokes prior sessions.
- Suspended users lose protected access immediately.
- Role and ownership tests cover cross-account access attempts.

### Tutor onboarding

- Tutor can create a complete application with multiple valid offers.
- Unapproved tutors are not discoverable.
- Administrator can approve, request changes, reject, and review qualification evidence.
- Qualification verification is separate from profile approval.
- Tutor cannot grant themselves approval or verification.

### Discovery

- Combined subject/exam/level/price/format/location/credential/availability filters return only eligible matching offers.
- Sorting and pagination are deterministic.
- Search state is shareable and restored after profile navigation.
- Sample data is clearly labeled and excluded from real booking.

### Lessons and communication

- Learner can request a lesson; tutor can accept/decline; either party can cancel within the supported workflow.
- Accepted bookings cannot overlap for tutor or learner, including simultaneous requests.
- Existing request price and detail snapshots survive offer edits and archiving.
- Time-zone and daylight-saving cases display and book correctly.
- Rescheduling requires both parties' agreement.
- Booking messages are visible only to participants and authorized support.
- Notifications are durable and retryable.

### Reviews and administration

- Only eligible completed bookings create one learner review each.
- No fabricated ratings or verification claims appear.
- Reports enter an administrator queue and moderation is audited.
- Suspension removes tutor visibility and exposes affected upcoming lessons to support.
- Last active administrator cannot be removed or suspended.

### Quality and operation

- Automated tests cover the critical scenarios in Section 11.
- Core journeys are manually checked on mobile and desktop.
- Keyboard navigation, form labeling, focus behavior, and contrast are checked.
- Production secrets, HTTPS, mail, private evidence storage, backup, and restore are configured and verified.
- Policy pages, support route, launch age policy, and retention decisions are approved.

## 18. Implementation sequencing after BRD confirmation

1. **Foundation:** Confirm scope; evaluate authentication reuse; choose stack and data model; establish configuration and test harness.
2. **Accounts:** Roles, verification, reset, sessions, MFA, ownership checks, and secure administrator setup.
3. **Supply:** Tutor profiles, offers, availability, private evidence, and administrator review.
4. **Demand:** Search, filters, profile evaluation, favorites, and shareable discovery.
5. **Service:** Booking lifecycle, concurrency protection, rescheduling, messages, and notifications.
6. **Trust and operations:** Reviews, reports, moderation, account privacy controls, audit, and operational monitoring.
7. **Release validation:** End-to-end scenarios, accessibility/responsiveness, failure handling, security controls, and deployment readiness.

The small scaffold created before this BRD is preliminary only. It is not a finished implementation and does not establish the business baseline or satisfy these launch requirements.

## 19. Dependencies, risks, and mitigation

| Dependency / risk | Mitigation |
|---|---|
| Too little supply in a selected subject or location | Pilot in focused categories; measure no-result searches; recruit tutors before broad marketing |
| Weak tutor response rate | Clear response deadlines, reminders, visible pending queue, and operational follow-up |
| Misleading qualifications | Specific evidence review and accurately scoped badges |
| Scheduling and time-zone errors | Atomic conflict checks, explicit time-zone display, and DST/concurrency tests |
| External email failure | Durable retry, delivery monitoring, and recovery UI |
| Abuse or inappropriate tutoring interactions | Reporting, moderation, explicit age policy, and restricted contact data |
| Payment complexity introduced prematurely | Defer until policies, provider, and business model are approved |
| Overly broad initial release | Implement complete launch workflows in sequence; defer separately labeled capabilities |
| Referenced account module unavailable | Use independently reviewed local authentication or maintained provider |
| Credential documents expose private data | Private storage, bounded access, retention policy, and restricted review tools |

## 20. Decisions needed before implementation baseline

The product owner may accept the proposed defaults as one baseline rather than deciding every setting individually.

1. Confirm the **launch release in Section 7.1**, with payments and paid tutor memberships deferred.
2. Confirm **adult account holders only** at launch, with no child logins.
3. Confirm the **launch market and currency**; approved as Romania and RON.
4. Confirm **human tutor review and evidence-based qualification verification**.
5. Confirm whether the launch should use **local email/password authentication with administrator MFA** or a managed identity provider.

Everything else in this document is a proposed product requirement or configurable pilot default. Changes affecting account contracts, commercial obligations, age policy, or release scope should be resolved before implementing the affected feature.

**Product-owner confirmation:** Launch scope approved; Romania/RON selected; local email/password accounts with administrator MFA and adult account holders approved.
