# IB Options Recorder

Windows desktop application for recording Interactive Brokers stock-option prices
and model Greeks, with a separate, explicitly enabled live combo-trading tab.
Recording only requests market data; order submission requires a separate trading
connection, a reviewed ticket and explicit confirmation.

## Run

1. Install Python 3.11 or newer for Windows, including Tcl/Tk, and enable its
   `python` command.
2. Double-click `Setup.cmd` once to create an isolated environment and install
   the pinned IB Python client.
3. Start TWS or IB Gateway and log in. In its API settings enable socket clients,
   enable **Read-Only API** for recording-only use, and permit localhost. Use the configured socket port:
   typically TWS paper **7497**, TWS live **7496**, Gateway paper **4002**,
   Gateway live **4001**. Give this app a client ID not used by another app.
4. Double-click `Start-Recorder.cmd`.
5. In **Stocks & strikes**, enter the stock symbol, expiration (`YYYY-MM-DD`),
   minimum strike and maximum strike. Click **Load available strikes**.
   The app loads actual listed IB contracts; range endpoints are inclusive.
6. Each listed strike has independent **Call** and **Put** checkboxes. Both are
   checked by default for new sets wherever both contracts are available. Uncheck
   any unwanted contracts, or use **Calls only**, **Puts only**, **Both for all**
   or **Clear all**. Unlisted sides are shown as **Not listed**.
7. Click **Save stock / expiration** to persist the checked contracts. Repeat for
   other stocks or expiration dates. Saved sets show call and put strikes
   separately, and do not require a second save/apply step.
8. Configure connection details, recording interval, subscription pages and output folder in
   **Connection & settings**, then click **Start recording**.
   The **Live values & activity** tab shows the recorded values and IB errors.

To update, select a saved stock/expiration row and click **Edit selected** (or
double-click). Its range is populated and strikes are reloaded. **Only the last
saved choices are checked**, including leaving unselected strikes between saved
endpoints unchecked. Any additional strikes loaded while editing default to
unchecked. Adjust the symbol, expiration or range if needed, reload available
strikes, choose contracts, and click **Save changes**. Saving replaces the edited
set with exactly the displayed checked contracts; narrowing the range removes
contracts outside it. Unsaved changes do not affect recording.

Saving or removing stocks, expiration dates, strikes or option sides works
**while recording**, without a separate apply step.
Recording and the IB connection stay running. Saved changes drain the current
page, rebuild the rotation and restart from its first page after the configured
pause. Removed contracts are excluded from subsequent samples once the update
is applied. Each activation starts with fresh, blank quote values; late ticks
from an old page are ignored. You may
remove all rows to leave the session idle, then save new rows to
resume data collection without reconnecting.

Connection settings, recording interval, batch settings, data type and output folder still require
stopping first. Trading class, multiplier, exchange and currency filters are in
**Connection & settings**. Use these if IB reports ambiguous contracts.
Loading strikes requires TWS/Gateway even before recording starts. While stopped,
lookup uses a temporary connection that closes before you can start recording;
while recording, lookup reuses the active connection without interrupting samples.
Lookup failures and timeouts are shown explicitly; partial results are not used.
Settings are persisted in `settings.json` beside the application. Saving
alone does not start recording; the app always starts stopped. Staged edits do not
affect recording until saved. Existing CSV data is never deleted by updates.

Live Greeks require IB market-data subscriptions for **both the options and the
underlying stock**. The default **Auto Live/Frozen (US Eastern)** mode requests
Live on weekdays from **09:30 inclusive to 16:00 exclusive America/New_York**,
and Frozen otherwise. Daylight saving and weekends are handled automatically;
exchange holidays and early closes are not modeled. The mode is rechecked while
recording, including when a session crosses an opening/closing boundary.
Previously saved Live or Frozen settings both use this automatic policy.
Explicit Delayed and Delayed frozen choices remain available. Data availability
depends on IB entitlements; IB reports the actual data type in every CSV row.
Frozen data generally requires subscriptions too. Delayed mode can still return
live data when entitled. Missing data is never replaced with synthetic values.
Market-data line limits and broker pacing rules apply. There is no 200-contract
limit on saved selections; only the current page is subscribed. Your IB allowance
may be lower, or shared with TWS and other clients, so lower the page size to
leave sufficient headroom.

### Subscription rotation

Each stock/expiration/filter set is split into pages of at most the configured
**Contracts per page** (default **180**, allowed **1-199**). A call and a put at
the same strike count as **two** subscriptions. Pages visit each stock/expiration
in turn before proceeding to their next page, so a large first stock does not
keep all other stocks waiting until its entire strike range is complete.

The cycle is **subscribe -> collect and record -> unsubscribe -> pause -> next
page**, using the same recording connection throughout. All previous-page
cancellations are sent before the pause begins; no next-page subscriptions
start until after the pause. IB does not acknowledge individual market-data
cancellations, so this is a locally enforced request sequence, not a guarantee
about broker-side release timing.

Under **Connection & settings > Subscription pages and pacing**:

| Setting | Default | Meaning |
|---|---:|---|
| Contracts per page | 180 | Maximum simultaneous option subscriptions from this recorder; strictly below 200. |
| Collection window | 10 seconds | Time to receive and sample quotes after subscription setup. |
| Pause after unsubscribe | 2 seconds | Gap after sending all old-page cancellations; minimum 0.1 seconds. |
| IB request spacing | 0.05 seconds | Minimum spacing between contract lookups, subscriptions and cancellations, including concurrent strike discovery; minimum 0.025 seconds. |
| Batch setup timeout | 60 seconds | Maximum setup wait before collecting available values and explicitly incomplete rows. |

Contract qualification is cached across rotations, but prices and Greeks are
never carried into a new activation. Unresolved or failed contracts retry on
their next rotation. The live tab displays the page, stock, expiration and
current phase; its rows show the last captured page until the next starts.
The bold **Current request** line above Start/Stop remains visible on every tab,
showing the stock and expiration being subscribed or collected. It explicitly
shows no active request during pauses, idle recording and after Stop.
Removing all selections leaves the existing session idle; adding them resumes
rotation. Frequent saved edits restart the rotation and can delay later pages.
The independent trading connection is unaffected.

### Missing bid/ask recovery

When a subscribed option still lacks a valid, noncrossed bid/ask pair after two
seconds (or half the collection window if shorter), the recorder attempts the latest historical **BID_ASK** tick ending at
the current UTC time. This is a quote-history request, not last trade, previous
close, model price, or historical-bar averaging. A historical pair replaces
both sides together; live and historical sides are never mixed. Valid streaming
bid/ask takes priority as soon as it arrives.

History has independent IB permissions and pacing limits. Only one request is
pending at a time, requests are at least **21 seconds apart**, and a contract is
not retried within **60 seconds**. Requests time out after **15 seconds** without
blocking subscription rotation. Short pages or many missing contracts can defer
recovery to later rotations. Replies for a removed/expired page are ignored.
No historical bid/ask, withdrawn quotes, errors and timeouts are reported, not
replaced with invented prices. These requests add no streaming subscriptions.

Historical recovery is labeled **Historical BID_ASK @ [original UTC quote time]**
in the existing `data_type` field, followed by the reported streaming mode.
The CSV columns are unchanged: `bid_at` and `ask_at` still mean local **receipt**
time, not historical quote time. Selected-row details show the historical time,
and spread quote ages use that original time rather than making an old quote
appear newly priced.

## Live option and combo trading

The **Trading** tab uses an independent API connection so that recording can
continue. Nothing connects to trading or submits an order automatically.

1. In TWS/Gateway, allow API order submission by turning **Read-Only API off**.
   This is not required for recording-only use.
2. In **Trading**, set the live socket port (TWS usually **7496**, Gateway
   **4001**) and a dedicated, nonzero client ID (default **20**, different from
   the recorder's ID). The Host comes from **Connection & settings**.
3. Click **Connect** and choose the account returned by IB. This version only
   supports verified `U`-prefixed live accounts. `DU` paper accounts and other
   account identifier formats are not enabled. The port alone is not treated as
   proof of a live account.
4. Click **Trade option spreads** at the top to open the order ticket.
   **Spread templates** is its default form, with no legs or strikes preselected.
   The standard 100-share contract series is preferred over mini/adjusted
   classes; if none is available, choose a series explicitly. Select Vertical,
   Calendar, Diagonal or Butterfly, a stock/series, Call/Put, expirations and
   strikes. Valid form changes update the draft and replace its limit with the
   bid/ask midpoint estimate; an invalid structure clears the old draft.
   After loading a stock chain, the ticket offers all its listed expirations
   and strikes, not just the expiration or strike window currently displayed.
   Calendar/diagonal leg quotes are requested as each leg is selected, including
   a valid first leg while the other is still blank. Custom legs subscribe when
   added/updated. These draft subscriptions do not change the displayed chain.
   The main window's option-chain panel can add quote choices for other stocks.
   **Advanced / custom legs** retains the manual 2-5-leg editor, including mixed
   call/put combinations, integer ratios, and editing/removing individual legs.
   A blank custom trading class uses the loaded stock chain's known standard
   class when available, so the ticket, quote subscriptions and midpoint use
   the same contract series. Explicit adjusted-class choices are preserved.
5. Enter combo quantity, positive net limit magnitude (or zero), **DEBIT** or
   **CREDIT**, and **DAY** or **GTC**. Leg ratio times combo quantity gives the
   number of contracts for that leg.
6. Click **Review & submit LIVE combo**. Every contract is resolved with IB
   before the confirmation shows exact legs, account, quantities and limit
   premium. **No** is the default. Only an explicit **Yes** sends the order.

New spread orders are one `BAG` limit order with direct exchange routing, not separate
per-leg orders. CBOE, ISE, BOX and PHLX routes are offered; IB/exchange support for
a particular strategy or leg count can be narrower and unsupported combinations
are rejected. New orders and canceled resends explicitly send
`NonGuaranteed=0` (guaranteed); they do not enable `NonGuaranteed=1`. This removes
an omitted setting, but does not prove that IB will accept a particular order.
There is no non-guaranteed or separate-leg fallback, and no market
orders. Parent combo action is BUY; net-debit prices are positive and net-credit
prices negative. Limit premium excludes fees and is **not** a margin requirement
or maximum-loss estimate. Frozen quote mode does not make options tradable
outside exchange hours; IB may hold or reject orders.

### Option-chain quote panel

The dark **Trading** workspace has stock tabs across the top, a **Quote panel**,
an **Orders / Strategy Builder / Log** section, and a full-width option chain
below. Drag the horizontal dividers to resize the sections. Calls are on the
left, strikes in the center, and puts on the right, with synchronized scrolling.
The workspace uses dark backgrounds and white text; editable fields and selection
lists use white backgrounds and black text.

Enter **any stock symbol** and
currency, then click **Load chain**. This uses the Host/Port from
**Connection & settings** and a separate **Quote client** ID (default **21**),
distinct from recording and trading. Loading/quoting works without connecting
to live trading or enabling order submission.

Choose the contract series (trading class/multiplier) and an expiration tab.
The expiration dropdown also exposes later dates not shown in the shortcuts.
The default strike window is the nearest listed strike to the stock's latest
available reference price, plus **10 listed strikes below and 10 above** (up to
21 strikes, fewer near the ends of the listed range). This is a count of listed
strikes, not a +/- $10 price range. Calls and puts are requested for each.

**Configure chain** changes the automatic strike count or chooses **Manual**
selection. In Manual mode, Ctrl/Shift-select strikes or enter an inclusive range
and click **Select range**, then **Apply chain configuration**. Configuration is
remembered per stock/currency/trading-class/multiplier for this app session and
is reused when changing expiration or revisiting that stock.

**Switching stock tabs or expiration tabs keeps previous option-chain subscriptions
warm when capacity permits.** Current option pages and legs needed by an open
ticket or working order take priority. Spare lines retain previously visited
contracts; when space is needed, the **oldest cached option subscriptions are
closed first (FIFO)**, not the least recently viewed or farthest strikes.
Revisiting a retained contract reuses its request without resubscribing.
Evicted quotes remain price-cached and are labeled as no longer streaming. Rapid stock
switches cancel obsolete lookups; late results cannot restore a previous chain.
Recorder subscriptions are independent and are not canceled by browsing.

The **Quote panel** contains the selected stock and its previously traded/saved
spread combinations, not a second copy of the individual option chain or draft.
Spread bid/ask/mid are signed, ratio-weighted estimates from leg bid/ask, with
the oldest quote age and actual streaming/cached data status. They are indicative,
not synchronized exchange combo quotes. Click a saved spread's **bid to SELL**
the combination (reverse its leg actions), or **ask to BUY** its original legs.
This opens a draft with its saved quantity/route/TIF and the clicked side's price;
it never submits automatically. That clicked price stays fixed until edited or
**Follow mid / Use mid** is selected.
Use Ctrl/Shift to select multiple spread rows, then **right-click > Delete** or
press **Delete**. This removes those saved combinations from both the Quote panel
and Previous spreads, including across restarts. The stock quote cannot be
deleted. Current drafts and broker orders are unchanged; their required leg
subscriptions remain tracked.

The selected stock keeps a **streaming stock quote** alongside the option pages.
It survives expiration changes and option-page rotations. Previously visited
stocks also keep live stock quotes while their cached option subscriptions
remain; those stock streams count toward the same budget and close when their
cached options are evicted. Stop cancels all stock and option streams.
The Quote panel updates stock bid/ask, midpoint,
last/reference and age, with the actual Live/Frozen mode and streaming/cached state.
The automatic strike window uses stock last, bid/ask mid, or previous close,
in that order. Stock ticks do not continuously recenter the selected strikes.
If no reference is available, automatic selection
does not guess: the panel reports the error and allows manual configuration.
If streaming later supplies the missing reference, automatic selection can resume.

The chain shows call and put bid/ask/mid and available delta, gamma and IV.
Select a row for quote ages, actual data sources and status.
**Single-click a call or put bid to open a SELL option ticket; click its ask to
open a BUY ticket.** The exact stock, expiration, strike, right, class and multiplier
are preserved. The editable limit starts at the clicked bid/ask. Bid/ask/mid keep
updating without moving a manually entered limit; **Use mid** copies the current mid.
Choose quantity, route (SMART or a supported direct exchange), and DAY/GTC, then
review and explicitly confirm. These are standalone `OPT` limit orders, not
one-leg `BAG` combos. Opening a ticket alone never submits an order.
After the submission request is sent successfully, the option ticket closes;
follow its acknowledgment and fills in **Orders**. Declining confirmation,
submission errors, and immediately reported rejections leave the ticket open.
Chain metadata contains expiration/strike sets, not
a guarantee that every cross-product contract is listed: each selected option
is qualified exactly with IB before subscription, with failures shown explicitly.

Quotes start for the selected expiration/strikes, using the recorder's automatic
Live/Frozen policy and historical BID_ASK fallback. More contracts than the
remaining capacity are paged using the configured collection window and pauses.
The panel refreshes active quotes about once a second; retained warm pages also
continue streaming. Stops and evicted pages/selections are labeled as cached,
with their original quote ages and sources.

Recording and chain quotes share an app-wide **199-line** budget. While
recording, its configured **Contracts per page** are reserved; the quote connection uses
the remainder (default **19**, or **199** when recording is stopped).
Each streaming stock uses **one** of these lines. With only the selected stock
streaming, this leaves **18 option lines** with the default 180-line recording
reservation, or 198 option lines without recording. Warm option/stock streams
use only spare capacity; they do not take lines reserved for current option
pages, open-ticket legs, working orders, or recording.
A call plus put uses **two** lines. If recording reserves all 199, chain quotes
pause and resume when capacity returns. If only one quote line remains, it is used for the stock while
option pages pause. Stock and option quotes resume as their capacity returns.
Starting recording drains/reduces chain
subscriptions before recording can acquire those lines. Cancellations retain
their budget slots for the configured pause. Request pacing and historical
request spacing are shared across both connections. This is local accounting,
not broker-side cancellation acknowledgment or a reservation against TWS/other
applications; existing IB account limits still apply.

Matching option streams on the same TWS host/port and quote exchange are reused
across recorder pages, the chain, saved spreads and tickets. Repeated/shared legs
do not create duplicate market-data requests; contract-ID allocation also prevents
simultaneous duplicate requests. A recorder page rotating away or stopping hands
missing quote coverage back to the trading connection. Different TWS endpoints
or quote exchanges remain separate feeds.

Working-order legs take priority, followed by open-ticket legs, within the quote
connection's remaining capacity. They are retained across stock/expiration/page
changes, including partially filled orders, and released when no longer needed.
Saved-spread legs share the remaining paged capacity with the browsed chain.
If required legs exceed available capacity, the quote status reports the shortage;
browsing pauses rather than exceeding the budget. Cached/unavailable quotes and
their ages remain explicit. Closing a draft releases its draft-only retention.

Panel quotes are **memory-only**: they do not add recorder selections, write CSV
files or place orders. Previously selected stocks/expirations remain available
to spread templates for calendars/diagonals, even while viewing another
expiration. **Clear** in Configure chain removes the current selection and its
unneeded cache; contracts still needed by tickets/orders remain tracked.
**Stop quotes** closes just that quote connection and keeps cached values for pricing.
Load again to reconnect. Chain choices/cache are session-only.

### Spread templates and bid/ask pricing

Click **Trade option spreads** to open the ticket without submitting anything.
Its **Spread templates** form is selected by default. Its dropdowns offer
saved recorder contracts and the stock chain's listed contracts, grouped by
the selected stock, source exchange, currency, trading class and multiplier. Choose **Call**
or **Put**:

| Template | Fields |
|---|---|
| Vertical | One expiration, buy strike and sell strike. |
| Calendar | Buy expiration, sell expiration and a common strike. |
| Diagonal | Separate buy/sell expirations and strikes. |
| Butterfly | One expiration, equally spaced lower/body/upper strikes, and buy-wings or sell-wings direction with 1:2:1 ratios. |

The preview shows each leg's monitored bid, ask, midpoint, actual data mode,
quote/receipt age and status. It estimates the net midpoint as the sum of bought-leg
midpoints minus sold-leg midpoints, weighted by ratio. Positive means debit;
negative means credit. Synthetic bid/ask uses the opposite side for sold legs.
All prices are per share, excluding fees; this is not a broker combo quote or
an execution guarantee. Missing or crossed bid/ask prevents an estimate;
last, previous close and model price are never substituted.

The latest valid retrieved bid/ask pairs are retained **in memory**, across
subscription pages and recording stops, for order setting. Active-page ticks are
read when pricing a ticket, without waiting for the next CSV sample. An empty,
failed or disconnected response does not erase the last valid cached pair;
the preview labels retained values and the latest response status. Older queued
samples do not overwrite newer timestamped quotes. Removing a monitored contract
removes its cached values; closing the application clears the memory cache.
This cache does not fill current CSV rows with values from an earlier page.

These values are **not simultaneous**, may be frozen/delayed/historical, and can be
older than the sampling interval because each contract refreshes per rotation.
The preview identifies stopped/disconnected recording and quote/receipt ages.
Stopping keeps these labeled cached values; removing contracts removes their
cached values. CSV recording and fresh quote activation remain unchanged.

Changing a template updates the draft, and its limit and debit/credit
selection are always replaced by that template's bid/ask midpoint, overwriting
any previous manual price. If valid
bid/ask is unavailable, the old limit is cleared so you can price the new spread
manually. Adding, editing or removing a leg also recalculates and overwrites the
limit for the revised combo. An incomplete one-leg draft has no automatic combo
limit. With **Follow mid** enabled, quote refreshes update the draft limit. Otherwise,
they update only the indicative midpoint and preserve the manual limit.
**Use mid** copies the latest estimate and resumes following.
Review quantity, price increments and route before the
normal live confirmation. A valid structure can also be loaded without quotes
and priced manually. Templates work without a trading-order connection. With the
quote connection running, each selected leg reuses an existing subscription or
requests one if missing, independently of the visible chain expiration. A live
trading connection also starts the separate quote service when tracked legs need it,
using the quote Host/Port from Connection & settings. The custom
editor still supports up to five legs, including structures outside these
templates. Its **Spread templates...** popup is also retained, with an explicit
**Replace draft ticket legs (does NOT submit)** button.
The ticket can be closed and reopened without losing its current draft.
Its underlying-stock line shows the draft stock's latest available reference,
bid/ask, actual data mode, streaming/cached state and quote age using the existing
stock feed. A different stock's cached quote is never shown as the draft stock.
It also closes automatically after a successful submission request, while
retaining the draft for reopening. Declined confirmation, submission errors,
and immediately reported rejections leave it open.
The main **Strategy Builder** section shows draft legs and indicative pricing.
The order's indicative midpoint follows active leg quotes about once a second,
without waiting for a CSV write. **Follow mid** starts enabled and also updates
the draft limit magnitude and DEBIT/CREDIT direction. Editing the limit or
direction manually switches following off; **Use mid** or checking **Follow mid**
turns it on again. Limits are not moved while an order action is in progress.
No existing broker order is automatically repriced.
Editable limit-price boxes include small up/down arrows and Up/Down keyboard
steps of **0.01**, while still allowing direct typing. Signed combo update/resend
prices can cross zero; standalone option prices and debit/credit magnitudes
cannot go below zero. Using an arrow counts as a manual edit and disables
Follow mid for the spread draft. Arrows never submit an order.
Only **Review & submit LIVE combo**, followed by explicit confirmation, submits.

### Previous spreads

The spread ticket's **Previous spreads** tab lists combinations accepted by IB
through this app. They are saved atomically to **`spread_history.json`** beside
`settings.json` and remain available after restarting. Each entry retains all
legs, BUY/SELL directions, ratios, expirations, strikes, contract classes and
multipliers, plus the last quantity, route and time in force. Reusing the same
combination updates its entry rather than adding duplicates.

Select an entry and click **Load selected spread into draft**. The custom-leg
editor opens with that combination and a newly calculated bid/ask midpoint.
If quotes are unavailable, its limit is blank rather than reusing the old trade
price; load the relevant chain quotes or enter a price manually. Account details,
old limits and broker order IDs are not saved. Loading never places an order:
review and confirmation are still required. Declined reviews and rejected
submissions are not added; trades from outside this app are not imported.
To remove saved combinations, select one or more rows (Ctrl/Shift for multiple),
then **right-click > Delete** or press the **Delete** key. Deletions persist across
restarts and affect only the saved list, not the current draft or any broker orders.

The recording exchange (often SMART) is independent of the **Trading Direct
route**. Loading a template does not change that route or enable non-guaranteed
execution. Broker rejections report **Rejected** with the full error and remove
the order row, rather than remaining PendingSubmit; a rejected modification does not reject the existing
working order.

### Modify, cancel, or resend

In **Trading > Orders**, the order list loads active API orders on connection and via **Refresh open
orders**, then tracks broker acknowledgments, filled quantities and status.
Fully filled, confirmed canceled, and rejected orders disappear from this main
list. Partially filled working orders remain visible with their remaining quantity.
Rejection errors are still reported, and internal records are retained.
Order rows, empty table space and headings use dark backgrounds and white text,
including under the Windows native theme.
Only orders owned by the connected trading client ID and live account can be
modified/canceled. Reuse the same client ID after reconnecting to manage that
client's existing orders. Orders from other API clients are view-only. Manual
TWS orders are not automatically bound or taken over.

The **Current mid** column updates from working-order leg quotes about once a
second, independently of the browsed chain. Reconnected option-combination legs
are resolved by their actual IB contract IDs, not inferred from a current draft.
Option midpoints are nonnegative; combo midpoints use the contract's signed,
ratio-weighted value. The quote-status column shows source, cached state and age.

Select an active limit order and click **Update price...**. The edit dialog
starts at the latest available midpoint and allows a manual signed IB limit.
Missing quotes leave it blank; the previous limit is never silently substituted.
Click **Review LIVE update** and confirm. Its order ID, quantity, legs and other settings are
preserved. Signed prices are IB's native order prices: for BUY combos, positive
means debit and negative means credit; SELL reverses that interpretation.
**Cancel order** requests cancellation of the selected active order. Both actions
require explicit confirmation, and a request is not a confirmed cancellation.
Watch the broker status. A fill/update arriving during confirmation causes the
stale action to be rejected so you can review it again.

A confirmed canceled standalone, direct-routed limit combo remains available
through **Resend canceled spread...**, outside the main order list. Choose the
canceled spread, enter an updated signed price and confirm. It creates a
**new order ID**, leaves the canceled order unchanged, and submits **only the
unfilled quantity**. The same canceled order cannot be resent twice. Linked
parent/OCA orders and non-guaranteed combos must be managed in TWS instead.
Canceled/filled history is retained only for the current trading connection:
IB's open-order snapshot does not recover canceled orders after reconnect/restart.

Closing/disconnecting this app does **not** cancel working orders. Orders remain
at IB according to their time-in-force. Submission errors or lost connections
are never automatically retried; an ambiguous outcome must be checked in TWS and
via refresh before another order is considered.

## Recording format

IB sends streaming market data for the **active page only**. During its collection
window, the app samples at **Record every (seconds)** (minimum one second),
starting after the first interval. It always saves a final sample before
unsubscribing, even if the collection window is shorter than that interval.
No rows are written for inactive pages, and no quote values are reused from
earlier activations. Missing prices/Greeks remain explicit when IB has not
delivered them within the collection window.

**A contract's refresh interval is the entire rotation**, not just the recording
interval. It includes setup, collection, paced cancellations and the pause for
every page. Increasing the watchlist increases that refresh time. Files still
rotate on the same two-hour UTC boundaries, independent of subscription pages.

CSV files use fixed **UTC** windows: 00:00-02:00, 02:00-04:00, etc. A file is
created on the first sample in a window, not when no samples exist. All strikes
for one symbol, expiration, call/put side, exchange, currency, trading class and
multiplier share a file:

```text
options_AAPL_2027-01-15_C_SMART_USD_default_100_20261124T220000Z_20261125T000000Z.csv
```

Rows include sample time, full contract identity, IB contract ID/local symbol,
reported data type (or labeled historical quote source/time), bid/ask/last/close/mid, implied volatility, delta, gamma, vega,
theta, model option price and underlying price. Greeks come exclusively from
IB's **model option computation** ticks, not a mixture of bid/ask/last Greeks.
IV and delta are fractions, not percentages. Other Greeks use IB's native units.

Each price and the model-Greeks group has its own **UTC receipt timestamp**,
distinct from the recording time. These are local receipt times, not exchange
timestamps. Quiet markets, delayed/frozen data, and disconnections can produce
repeated values with old timestamps. `OK` indicates field completeness, **not
freshness**; check timestamps and data type. Missing values are blank, not zero.
An unavailable price tick clears its previous value. Invalid/crossed bid-ask pairs
have no midpoint.

### Outside trading hours

Live mode can return no current bid/ask after the market closes, while still
returning a previous-close price. A close-only row is `PARTIAL` when model
IV/Greeks are missing. The live table shows **Prev. close**, **Model price** and
**Underlying**, and selecting a row explains which prices and Greeks were
received or are missing. This explanation also distinguishes a previous close
from a live quote; `PARTIAL` does not mean all values are present.

For last available quotes after hours, use **Auto Live/Frozen (US Eastern)** under
**Connection & settings > Data type**. It requests Frozen outside the configured
weekday session, and attempts paced historical bid/ask recovery if needed.
Frozen requires the
same market-data subscriptions as Live. **Delayed frozen** is a separate option
for delayed-data access where supported. Neither mode guarantees IB will supply
model Greeks. Automatic mode follows the Eastern-time schedule above; it never
silently switches to delayed data or invents missing values. The CSV columns and
two-hour file naming are unchanged.

Every batch is flushed and synced to disk and file handles are closed. Restarts
append to the same window file without repeating its header. Do not run multiple
recorder instances against the same output directory. Disk errors stop recording
and are shown in the UI; a batch can be partially written if an I/O failure
occurs partway through multiple files. Use local disk for predictable durability.

Invalid or ambiguous contracts produce explicit error rows while valid contracts
continue. Disconnected samples are marked `DISCONNECTED`, and any retained data
keeps its original timestamps. Fatal connection/startup errors stop the session.
Stop and start to reconnect after TWS disconnects or reports lost subscriptions;
there is no silent automatic resubscription. An API socket loss or message-reader
failure stops rotation instead of continuing to send disconnected requests.
Reader exceptions and their tracebacks appear in the activity log. Unavailable
Greeks from IB are treated as missing values, not reader errors.
The desktop app and computer must
remain running and awake to record; it is not a background Windows service.
Already expired contracts generally cannot be subscribed through this API.

## Verify

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

Tests use fake broker callbacks and temporary files, covering selection validation,
settings persistence, contract resolution, ticks and missing-value handling,
recording, disconnect status, two-hour rollover, live watchlist replacement,
bounded setup waits, fair page rotation, cancellation ordering, request pacing,
strict sub-200 subscription counts, stale-tick isolation and desktop apply controls.
The guided picker is tested for default choices, edit restoration, inclusive
range filtering, independent call/put persistence, discovery failures, stale
async results, and one-step live saves.
A live end-to-end market-data
test additionally requires your running TWS/Gateway and subscriptions.

Trading tests mock every IB submission/cancellation call: no real orders are
placed. Coverage includes call/put vertical, calendar and diagonal spreads,
the five-leg limit, debit/credit signs, confirmations, ownership, price-only
updates, cancellation acknowledgments, stale revisions, cumulative partial
fills, unique resend IDs, and duplicate-submit/resend prevention. Live execution
has not been verified by the automated tests. Spread tests cover all four
templates, ratio-weighted midpoint math, cached-page pricing, missing quotes,
monitored-only dropdowns, receipt ages and draft-only application.
