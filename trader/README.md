# Price Pressure

A local price-only, language-pretrained overlapping-token transformer experiment for one
security or a pooled universe.
The default network has **128 representation dimensions and 20 transformer layers**.
The default `--task trend` predicts future moving-average deviation, the first
meaningful up/down move, and a break of the current trend at several horizons.
It does **not** identify traders, prove manipulation,
or recover hidden intentions. Coordinated directional pressure is a testable
hypothesis, not a training label or an established fact.

## Install

```powershell
python -m venv .venv
.\.venv\Scripts\python -m pip install -e ".[test]"
```

Use your environment's Python in place of `python` below if necessary.

## Daily forecasts

```powershell
python -m price_pressure download --symbol GOOG --frequency daily --output data\goog_daily.csv
python -m price_pressure train --csv data\goog_daily.csv --frequency daily --output runs\trend_daily
python -m price_pressure predict --csv data\goog_daily.csv --run runs\trend_daily
```

Defaults: 149-bar lookback (roughly seven trading months); horizons of 1, 5, and 20 trading bars.
The enlarged default model is computationally expensive on a CPU. For the
original small architecture, pass `--width 32 --layers 2` to `train`.

## Hourly forecasts

```powershell
python -m price_pressure download --symbol GOOG --frequency hourly --output data\goog_hourly.csv
python -m price_pressure train --csv data\goog_hourly.csv --frequency hourly --output runs\trend_hourly
python -m price_pressure predict --csv data\goog_hourly.csv --run runs\trend_hourly
```

Defaults: 149-bar lookback (roughly 21-22 regular trading sessions); horizons of
1, 4, and 24 observed hourly bars. These
are **not elapsed clock hours**: nights, weekends, and holidays do not count.
Yahoo regular-session hourly data can include a shorter final session bar.
Daily and hourly models are separate; daily data cannot train an hourly model.
Public hourly history is provider-limited, usually around two years. No synthetic
history is substituted if the provider fails.

## Multi-stock training

```powershell
$stocks = "GOOG","AAPL","MSFT","AMZN","META","NVDA","JPM","XOM","JNJ","WMT"
python -m price_pressure download-many --symbols $stocks --frequency daily --output data\trend_universe\daily
python -m price_pressure download-many --symbols $stocks --frequency hourly --output data\trend_universe\hourly
python -m price_pressure train --data-dir data\trend_universe\daily --frequency daily --output runs\quantized_daily --model-type quantized-patch --lookback 149 --bins 6 --patch-size 5 --patch-stride 2 --width 128 --layers 20 --batch-size 32 --learning-rate 0.0001 --progress
python -m price_pressure train --data-dir data\trend_universe\hourly --frequency hourly --output runs\quantized_hourly --model-type quantized-patch --lookback 149 --bins 6 --patch-size 5 --patch-stride 2 --width 128 --layers 20 --batch-size 32 --learning-rate 0.0001 --progress
python -m price_pressure predict --csv data\trend_universe\daily\GOOG.csv --run runs\quantized_daily
```

`download-many` retries each failed symbol once, records results in
`download_manifest.json`, and exits nonzero if any symbol still fails. Check the
manifest before training. `--data-dir` consumes all CSVs in that directory;
alternatively, `--csv` accepts a list of files with unique filename stems.

Daily and hourly models are trained separately. All stocks within a model share
calendar cutoffs for training, validation, calibration, and test. Each stock's
forward labels are purged at those cutoffs, even when histories have different
lengths or missing timestamps. Input windows and targets never cross stock
boundaries. Training-period normalization is pooled across stocks; baselines
are fitted per stock. Reports contain both pooled and per-instrument results,
and prediction CSVs identify the instrument.

Width and depth are configurable with `--width` (a multiple of four) and
`--layers`. Defaults are 128/20, approximately 3.06 million parameters including the next-state
pretraining head (2.83 million without pretraining), with the
130-feature quantized inputs and three forecast horizons. The earlier 256/24 experiment had approximately
12.67 million parameters, and the original 32/2 endpoint model had 19,523.
Saved models remain loadable because inference reads architecture and task
schema from metadata rather than applying new defaults to old weights.

Training remains computationally expensive on a CPU. Validation and evaluation
add time; early stopping may reduce the number of epochs. The run
saves its best validation weights to `checkpoint.pt` and updates `progress.json`.
With `--progress`, batch/epoch progress is also written to stderr. Interrupted
runs do not automatically resume; use a new output directory to restart.

The ten present-day selected stocks are not a survivorship-bias-free universe.
The previously examined GOOG test periods are not a fresh holdout, and pooled
observations share market exposures. A higher pooled score alone does not
establish that GOOG forecasting improved.

For new forecasts, download updated prices and rerun `predict`. An inference on
the original training CSV is a replay, not new out-of-sample evidence; the output
explicitly flags this. Downloads conservatively exclude the current UTC day's
daily bar and hourly bars less than one hour old. CSV imports must contain only
completed bars. Forecasts are made after the last supplied bar closes, not at an
assumed executable closing price.

## Rolling daily and hourly candle words

### Monday-only specialists

```powershell
python -m price_pressure forecast-train --data-dir data\trend_universe\daily --frequency daily --target-scope monday --nn-widths 16 32 --tree-iterations 50 --nn-epochs 30 --output runs\monday_daily --progress
python -m price_pressure forecast-train --data-dir data\trend_universe\hourly --frequency hourly --target-scope monday --nn-widths 16 32 --tree-iterations 50 --nn-epochs 30 --output runs\monday_hourly --progress
python -m price_pressure forecast-predict --csv data\trend_universe\hourly\GOOG.csv --run runs\monday_hourly
```

These separate single-bar models predict only the full Monday daily candle or
Monday's **09:30-10:30 America/New_York** candle. Both forecasts are made after
the preceding session closes, before observing Monday's opening price. Movement
includes the unknown weekend gap; body colour separately describes open-to-close.
They do not skip intervening sessions, predict holiday Mondays, substitute
Tuesday for Monday, or accept `--opening-price`. Supply complete data through the
session immediately before the target Monday; stale Thursday data cannot forecast
Monday when a Friday session is missing.

The categorical ladder is unchanged. Candidates compare a small NN, boosted trees,
an interpretable conditional-pattern model, a Monday-only prior, clock/transition
baseline and persistence. Weekly context and the four preceding actual Monday
outcomes are ablated; hourly models also compare zero/five completed-day profiles.
The 149-bar aggregate lookback remains, supplemented by older Monday outcomes when
the selected model uses them. Missing required candles are never fabricated.
Monday specialists decode the most likely aggregated `down/flat/up` direction,
then the most likely rung within that direction. Reports evaluate this exact
decoder and include its direction probabilities. Existing all-session artifacts
retain maximum-individual-rung decoding.

Pattern hypotheses include prior-week return/range/efficiency, the final session's
candle and closing bars, preceding Mondays, and a few predeclared interactions.
Three expanding **training-only** windows refit preprocessing on earlier data and
evaluate later Mondays. Sparse cells back off to a shrunk Monday prior.
Validation selects the deployable backend; calibration and test remain separate.
Reports expose conditional probabilities, every hypothesis's temporal results,
distinct Monday counts and paired four-week block uncertainty intervals, keeping
all stocks from the same Monday together. These diagnostics do not establish
statistical significance after multiple comparisons. Previously inspected
historical data remains previously inspected, not a fresh holdout.

The completed ten-stock experiment is saved in `runs\monday_daily`,
`runs\monday_hourly` and `runs\monday_comparison.json`. Validation selected the NN
in each case. Test three-way direction accuracy was 39.7% daily versus a 43.3%
Monday prior, and 55.8% opening-hour versus the same 55.8% prior. The opening-hour
NN always predicted up; its balanced direction accuracy was 33.3%.
Neither experiment produced any 60%-confident directional forecasts, and no
conditional pattern passed the expanding-window stability rule. These results
do not demonstrate a useful price-pattern edge beyond Monday base rates.
Saved GOOG forecasts are November 16, 2026 historical replays. The supplied
data ends November 19; forecasting November 23 requires the missing November 20
session, not fabricated Friday candles.

### All-session forecasts

```powershell
python -m price_pressure forecast-train --data-dir data\trend_universe\daily --frequency daily --output runs\symbol_calendar_daily --progress
python -m price_pressure forecast-train --data-dir data\trend_universe\hourly --frequency hourly --output runs\symbol_calendar_hourly --progress
python -m price_pressure forecast-predict --csv data\trend_universe\hourly\GOOG.csv --run runs\symbol_calendar_hourly
```

Daily forecasts cover each of the next **15 trading sessions**. Hourly forecasts
prioritize the next bar and also give directly predicted candle words for the remaining
bars of its trading session. They do not recursively invent future input bars.
Call `forecast-predict` after appending each newly completed actual bar to refresh
the entire path. At a session close, the next path is for the following session.
An actual new-session opening price can be supplied with `--opening-price`;
no opening-bar high/low/close is fabricated.
For an opening update, the movement token still measures the first candle's
close versus the preceding session's close, including the already known gap.
Colour describes close versus that candle's open. Planned-opening and
observed-opening results are reported separately; they are different prediction tasks.

The NYSE calendar supplies regular opens/closes, holidays, early closes and DST.
A regular day contains six one-hour bars and one final 30-minute bar.
Every forecast's session-bar index, duration, opening/closing flags and
early-close status are explicit model inputs. The seven slots are not treated
as interchangeable hours. Forecasts show each target's start/end, duration and
opening/closing status.
No hourly path silently extends past its target session's close.

Inputs **and targets use the identical movement ladder**:
`down3, down2, down1, flat, up1, up2, up3`. A rung is half the preceding
bar's causal 14-bar ATR. Close-to-previous-close movement is rounded to the
nearest rung, with half-rung ties away from zero. Outer classes include moves
larger than three rungs. This is a volatility-normalized ladder, not fixed
dollar spacing across stocks or changing market regimes. Each future token is
that future bar's movement from its preceding actual close, not a cumulative
move from today's forecast origin. No continuous price target, regression
head, predicted dollar level or post-hoc rounding is used.

Each candle word also has `red/doji/green` body colour and
`narrow/medium/wide` spread; inputs additionally describe close position and
wicks. Symbol codes retain their meaning rather than being refitted as quantile
bins. Both backends receive identical categorical inputs, 149-bar local summaries,
the latest five ordered candle words and discretized completed-bar indicators.
Other continuous context features use training-only six-bin quantization.
Both target weekday and target session-bar index are supplied directly, together
with the observed origin's weekday and session-bar index. Explicit calendar-week
context summarizes the latest completed week's return, range and efficiency,
its final trading day's candle word, and (hourly only) its last two scheduled bar
words. With this hourly grid those are 14:30-15:30 and 15:30-16:00 on normal days;
an exact 15:00-16:00 candle cannot be recovered without finer source data.
The observed portion of the current week is summarized separately. Holiday-aware
week-ending flags distinguish the transition to the following week's first
session; no future Friday/day/weekly high, low or close enters a partial-week input.
Validation compares models with and without these additional weekly summaries.
Daily volatility scales use the 14 most recent complete observed sessions when
older sessions have missing bars; no missing candle prices are filled. Live
inference requires only the completed-day profiles actually used by the selected
model (zero, five or 22), and reports incomplete past sessions in `input_quality`.
An unavailable required weekly/day profile still raises an explicit error.
Hourly context compares no daily profiles,
five completed-day profiles and 22 completed-day profiles. Each profile preserves
the day's seven ordered movement/colour/spread words, availability of each scheduled
bar, gap, range, total return and trend efficiency. Short-session absent slots
are unavailable, not fabricated prices. The current day is summarized only
through the latest actual completed bar. Daily ablations compare the presence
and absence of burst/pullback inputs.

Small two-layer categorical-embedding neural networks and depth-three histogram
boosted classifiers learn shared direct-horizon categorical probabilities for
movement, colour and spread. Candidate searches use chronological
validation only. The next-bar validation objective receives half the weight;
remaining horizons share the other half. A smoothed one-/two-step transition baseline,
repetition of the latest observed word,
and a 50/50 NN/tree ensemble are also validated. If the baseline wins, it is
selected honestly rather than forcing a neural winner.

A separate chronological calibration segment fits multiclass temperatures.
Outputs contain integer signed rungs, candle words and class probabilities,
not estimated prices. Reports include next-bar opening/closing/interior results,
separate results for each hourly slot (including 30-minute closing bars),
exact-rung and direction accuracy, balanced accuracy, log loss, direction Brier
score, class frequencies and confidence with coverage.
The transition baseline also conditions on target weekday, session slot and
duration, with explicit sample-count backoff for sparse calendar/pattern cells.
Existing historical holdouts have been inspected before and are not fresh
evidence. Predictions refresh from new observations; retraining is a separate
`forecast-train` run and can use only fully matured future labels.

## Weekday chart-pattern experiments

`pattern-train` compares five feature hypotheses: candle-only, support/resistance
levels and events, fast geometric setups, stricter setups, and multiscale geometry.
It fits a separate selection for Monday through Friday without modifying the
existing forecasting artifacts:

```powershell
python -m price_pressure pattern-train --data-dir data\trend_universe\daily --frequency daily --output runs\chart_daily
python -m price_pressure pattern-train --data-dir data\trend_universe\hourly --frequency hourly --output runs\chart_hourly
python -m price_pressure pattern-predict --csv data\trend_universe\daily\GOOG.csv --run runs\chart_daily
python -m price_pressure pattern-predict --csv data\trend_universe\hourly\GOOG.csv --run runs\chart_hourly
```

Both tasks forecast **one next bar**: the next daily candle, or the next session's
09:30-10:30 ET opening candle. Hourly input must end at the preceding session's
completed closing bar, and that session must contain all scheduled bars.
Opening-hour close-to-close movement includes the unknown overnight gap;
body colour separately describes open-to-close movement. An optional
`--weekday Monday` checks the actual next target; it never skips intervening
sessions. Holidays and early closes follow the exchange calendar.

Geometric features cover 20/60/120 observed bars with two- or four-bar pivot
confirmation delays. They describe triangles, wedges, double tops/bottoms,
head-and-shoulders, compression, touches, neckline confirmation, breakouts,
retests, failed breakouts and rejections. Breakouts use the preceding bar's
projected boundary and ATR; subsequent event levels remain frozen for five bars.
Incomplete windows have availability flags and cannot create a setup across
missing scheduled bars. Hourly models also receive geometry from complete daily
sessions, including the completed origin session. Inputs use categorical
candle words and training-only six-bin geometry; binary setup flags remain
binary. Outputs remain the same seven signed movement rungs, three body colours
and three spread classes, never continuous price estimates.

The research motivation is conditional information, not advertised pattern
"win rates": [Lo, Mamaysky and Wang](https://www.nber.org/papers/w7613) found
information in some stock patterns; [Osler](https://www.newyorkfed.org/research/epr/00v06n2/0007osle.html)
found variable support/resistance efficacy in FX; and
[Savin, Weller and Zvingelis](https://ideas.repec.org/a/oup/jfinec/v5yi2p243-265.html)
reported conditional head-and-shoulders information with limited stand-alone
profitability in their sample. None establishes reliability for these stocks
and horizons without testing.

All stocks share calendar-week 60/15/10/15 partitions with whole-week embargoes.
Round one compares shared NN16 and boosted-tree50 models on early validation.
Round two compares weekday NN32, tree100, event-gated tree and 64-neighbour
analogues on later validation, using candle-only and validation-selected geometry.
All five winners are frozen before separate calibration and test evaluation.
Priors, clock-conditioned transitions and persistence remain eligible winners.
Reports preserve every trial, direction and exact-rung accuracy, balanced
accuracy, log loss, confidence coverage and paired four-target-date block
intervals. Simultaneous stocks stay together rather than counting as independent
dates. Inference reuses saved quantization, models and calibration, with only
the necessary trailing geometry recalculated.

`proper_gate_passed` requires a learned winner, a positive lower 95% log-loss
gain bound versus the validation-selected baseline, at least two percentage
points of balanced-direction improvement, and at least 60% confident-direction
accuracy at 5% coverage. This is a historical screening rule, not profitability
or fresh-holdout proof: the ten-stock history has already been inspected.
Updating the input CSV refreshes the forecast; retraining parameters requires
a new `pattern-train` run with matured labels.

### Measured chart-pattern results

The two-round experiment fitted 38 candidates per frequency on the ten-stock
history ending November 19, 2026. Selections below were frozen on validation,
not chosen from the best test scores. Percentages are pooled **down/flat/up
direction accuracy**, with the validation-selected baseline in parentheses:

| Weekday | Daily selection | Daily direction | Opening-hour selection | Opening direction |
| --- | --- | ---: | --- | ---: |
| Monday | Weekday prior | 42.32% (42.32%) | Shared strict-geometry NN | 58.64% (58.64%) |
| Tuesday | Shared fast-geometry NN | 33.38% (32.03%) | Weekday candle-only NN | 45.22% (45.65%) |
| Wednesday | Shared candle-only trees | 34.73% (36.76%) | Clock/transition baseline | 46.96% (46.96%) |
| Thursday | Shared support/resistance NN | 35.63% (31.83%) | Shared fast-geometry NN | 42.17% (42.17%) |
| Friday | Shared support/resistance trees | 32.90% (33.33%) | Shared candle-only trees | 46.84% (46.84%) |

Daily test periods have 69-74 distinct dates per weekday; opening-hour periods
have 19-23. Ten simultaneous stock rows do not create ten independent dates.
All ten selections have zero coverage at calibrated 60% directional confidence,
and **none passes the historical reliability gate**.

There is limited information rather than a demonstrated directional solution.
Tuesday's daily exact-rung accuracy improved from 20.14% to 23.51%, but its
direction-gain interval includes zero. Thursday's opening-hour log loss improved
from 1.8715 to 1.8257, with a nominal paired four-date-block gain interval
[0.0191, 0.0754], but direction and exact-rung predictions matched the prior.
This interval is not adjusted for testing multiple weekday hypotheses, and the
history is not fresh. Monday's 58.64% opening direction score also matches a
constant prior and has only 33.33% balanced direction accuracy.

`runs\chart_comparison.json` summarizes both frequencies; `runs\chart_daily`
and `runs\chart_hourly` preserve full reports, every fitted model, candidate
calibrations and held-out predictions. GOOG forecasts for each weekday replayed
all three probability heads within 1e-6, as did NN16/NN32, boosted, gated and
analogue artifact checks and the actual CLI. Latest-file forecasts target Friday,
November 20, 2026; these are not live-market forecasts. The app can refresh
categorical forecasts, but these experiments did not establish a dependable
directional model for every weekday.

## Event-specific research mode: NN versus boosted trees

`event-train` runs a separate continuation/reversal experiment without modifying
the transformer runs or their APIs:

```powershell
python -m price_pressure event-train --data-dir data\trend_universe\daily --frequency daily --output runs\events_daily --progress
python -m price_pressure event-train --data-dir data\trend_universe\hourly --frequency hourly --output runs\events_hourly --progress
python -m price_pressure event-predict --csv data\trend_universe\daily\GOOG.csv --run runs\events_daily --model boosted
```

Default selection: a close move of at least one prior ATR and twice usual
20-bar absolute speed starts a tracked burst. Forecast once at its first
pullback of at least 25% of the observed leg and 0.25 frozen-origin ATR.
If that first qualifying pullback already exceeds 75%, exclude the episode;
do not wait for a later recovery to admit it. Existing burst tracking lasts
20 bars and ends on a complete reversal. Eligibility is determined causally.

At the forecast close, freeze a continuation barrier 0.25 origin ATR beyond
the observed extreme, and a reversal barrier 0.25 origin ATR beyond the
original burst starting price in the opposite direction. Targets are the
first **future close** across either barrier, not intrabar high/low ordering.
Unresolved episodes are right-censored at the maximum forecast horizon.
Daily reports use 1/5/15 bars; hourly event reports use one observed bar.

Both models receive the same 84 features: selected price, multiscale trend,
burst/pullback and RSI/MACD states, 149-bar trailing summaries, and frozen
barrier distances. Short/medium summaries cover 5/20 returns; full summaries
cover all 148 returns in the 149 closes. Continuous inputs use training-event
normalization and six quantile bins; flags/directions retain their categories.
The NN uses feature-specific four-dimensional categorical embeddings and
two small hidden layers. The boosted model is a histogram gradient-boosted
classifier with depth three and seven leaves. Both predict discrete-time
competing hazards using only forecast-origin features and future step number;
neither receives observations from after the forecast.

Validation selects NN width from 16/32/64 and tree iteration count from
50/100/200. NN training caps at 80 epochs with eight stale validation epochs.
Calibration fits a separate hazard temperature. Both share pooled 60/15/10/15
calendar partitions, with full horizons purged across each boundary. `best`
selects the backend by validation event likelihood, never test performance.
Price-only transformer artifacts remain unchanged.

Reports compare log loss, Brier score, balanced accuracy, high-confidence
continuation/reversal accuracy **with coverage**, and resolution timing,
against training-only global/distance-conditioned hazards and always
continuation. Paired log-loss differences use calendar-block bootstrap intervals
to group simultaneous stock events. Per-instrument results and test predictions
are saved. Event files are a separate schema; `event-predict` returns
`eligible: false` with a reason when the latest bar is not a qualifying event.
Boosted pickle artifacts require the training scikit-learn version.

More dependent event examples are not independent evidence; these historical
test periods have been inspected before. The experiment does not measure
execution costs or profitability.

## Your own data

CSV columns: `timestamp,open,high,low,close` in ascending time order, without
duplicates or missing prices. Extra columns (including volume) are ignored.
Use consistently split/dividend-adjusted OHLC from one instrument. Frequency
checks catch obvious mismatches but do not validate exchange calendars or detect
every missing bar; horizons always count observations. The downloader uses
Yahoo Finance via yfinance with adjusted prices. Availability and historical
revisions are outside this project's control. Wholly empty provider OHLC rows
are excluded and listed in the download output and adjacent `.metadata.json`;
partially missing or invalid prices cause an error. Missing bars are never filled.
Machine-precision OHLC bound discrepancies (up to eight float64 epsilon units
relative to price) are tolerated and counted in download metadata; prices are
not modified. Material bound violations still cause an error.

## Trend features and targets

The new model has 130 price-derived inputs per bar: the previous 122 inputs plus
eight RSI/MACD features. Volume is excluded from both
training and inference. In addition to the original
candle/return features, it includes:

- ATR-normalized price velocity and acceleration, velocity per elapsed clock
  hour, and recent speed relative to its trailing average.
- Price minus EMA in ATR units, EMA slope, residual velocity/acceleration,
  MA crossing rate over 20 bars, and capped time since the last crossing.
- Confirmed swing higher highs/higher lows/lower highs/lower lows, structure
  direction/availability, distances to support/resistance, and current breaks.
- Explicit parent-timeframe trend direction, speed, acceleration, and deviation
  from its EMA: completed daily context for hourly forecasts, completed weekly
  context for daily forecasts.
- Parent-relative residual velocity/acceleration, oscillation position relative
  to its trailing amplitude, crossing rate, and causal phase sin/cos with an
  explicit phase-availability flag.
- Explicit monthly MA direction, speed, acceleration, and oscillation phase,
  alongside its deviation, swing structure, and break signals.
- Price-only burst direction, age, net leg size/duration/speed, observed pullback
  depth/duration/speed, retracement and duration/speed ratios, recovery from the
  deepest observed pullback, follow-through, and directional acceleration.
- RSI value/change/regime and ATR-normalized MACD line, signal, histogram,
  histogram velocity, and signal-crossing direction. RSI uses Wilder smoothing
  seeded by the first period's average gains/losses; a flat series has RSI 50.
  MACD uses causal, first-close-seeded EMAs. Indicators use the model's native
  bars, with `--rsi-period 14`, `--macd-fast 12`, `--macd-slow 26`, and
  `--macd-signal 9` configurable. RSI regime flags describe conditions, not
  hard-coded future trade directions.

Burst detection compares the completed bar's close change with **prior-bar ATR**
and the mean absolute close change in the preceding `--speed-window 20` bars.
Defaults require at least `--burst-atr 1` ATR and `--burst-speed-ratio 2` times
usual speed. These configurable thresholds identify observed bursts, not their
cause. The first qualifying burst starts a sequence tracked for at most
`--burst-window 20` observed bars. Its origin close and ATR are frozen. The net
leg extends to each newly observed directional closing-price extreme; there is
no hindsight pivot or assumed eventual turning point.

Pullback size is distance from that extreme to the current close. Duration is
bars since the extreme, including pauses. Retracement is pullback size / net leg
size; duration and speed ratios compare the pullback with that leg. Recovery
measures how much of the deepest pullback since the latest extreme has been
regained. A new extreme resets the pullback measurements and extends the leg.
A full reversal remains visible at its occurrence, then ends the event; expiry
also ends it. Inactive sequence measurements are zero with `burst_context_known`
false. Sizes use the frozen origin ATR; durations use the configured tracking
window. Ratios can exceed one and are not treated as bounded fractions.

New predictions expose these observed measurements under `burst_context` and
feed all 130 inputs through the same saved feature construction and scaler used
for training. Forecast targets remain the three tasks below; this upgrade does
not add a separate future reversal-time or pullback-depth output head.

Features are computed at local, day, week, month, and year scales. Local EMA
uses three observed bars; the day EMA uses seven hourly bars or two daily bars.
Weekly/monthly/yearly context uses EMAs over 5/21/252 observed daily sessions,
representative trading-week/month/year lengths rather than calendar periods.
For hourly data, these higher scales use only **prior completed New York
sessions**, never a full aggregate of the current session. This implementation
assumes US-equity regular-session hourly data. Daily data cannot reveal
intraday structure that it does not contain.

The additional parent context uses a two-parent-bar EMA and its changes.
Hourly forecasts use prior completed daily sessions; daily forecasts use prior
completed Friday-ending trading weeks. Current-session/current-week aggregates
are never fed backward into earlier forecasts. Parent speed is the magnitude
of its EMA change divided by current child-bar ATR, with direction supplied
separately. Acceleration retains its sign. Faster current-session/week behavior
remains available through the other price, MA, and structure inputs.

Thus hourly forecasts include completed daily context plus weekly-scale
EMA/swing context derived from completed daily sessions. Daily forecasts
include completed weekly context plus monthly-scale EMA/swing/phase context
over 21 daily sessions. These longer-term inputs accompany every bar in the
149-bar network window; they are not replaced by the network lookback.

Oscillation phase is an approximate causal proxy from the residual and its
velocity, using a frequency estimate from recent MA crossings. It is not a
known cycle or a forecast of the next turning point. Without at least two
recent crossings and sufficient amplitude, phase values are masked and the
availability flag is false. Position and toward/away motion remain observable.
No centered smoothing, hindsight peaks, or future Hilbert-transform samples
are used.

Price distances/speeds are normalized by causal ATR. Continuous inputs then use
training-only median/IQR scaling (std fallback for zero IQR, unit scale for
constants), with configurable `--feature-clip 8`. Direction/structure flags,
crossing rates, phase sin/cos, and other bounded signals retain their natural
ranges. The regression target is separately scaled per horizon using training
labels only, without clipping; predictions and errors are converted back to
origin-ATR units. Feature and target scalers are persisted in model metadata.

The default `--model-type quantized-patch` then fits six intervals per continuous
feature using **training-only normalized quantiles**. Binary flags retain their
two categories; signed directions/regimes retain three. Missing phase/event
measurements have a separate unavailable state, not the same state as a real
zero. Tied values may leave some intervals empty; occupied training-state counts
are recorded rather than claiming six distinct states for constant features.
Prediction reuses the saved scaler and bin boundaries without refitting.
Normalized continuous measurements are rounded to six decimal places before
both fitting and applying bins, preventing floating-point noise in effectively
constant features from becoming artificial categories. Raw prices are unchanged.

Feature-specific categorical embeddings are projected to bar representations,
then a learned temporal convolution combines overlapping five-bar sequences
advancing two bars at a time. With `--lookback 149 --patch-size 5 --patch-stride 2`,
the transformer receives **73 sequence tokens**, including the final bar.
The overlap is three bars. Order within each sequence is retained. The
lookback/patch/stride combination must align exactly; an incomplete last token
is rejected rather than silently dropping recent bars. Configure `--bins`,
`--patch-size`, `--patch-stride`, and `--category-dim` as needed.

Use `--model-type numeric` for the previous continuous-input, single-bar-token
architecture with its original 122 features. Saved numeric models do not acquire
new indicators or quantization. Quantization/sequence tokens may reduce noise,
but can also discard useful detail and do not solve target imbalance by themselves.

### Price-action language pretraining

The quantized CLI defaults to **causal autoregressive pretraining, then forecast
fine-tuning**. A training "phrase" is an actual consecutive 149-bar window from
one stock, expressed as 73 overlapping five-bar "words." Windows advance across
observed bars; no manually chosen rally/pullback narratives or hidden-intent
labels are supplied. At every word position, the transformer uses only that
word and earlier words to predict the two newly arriving bars of the next word.
The three already-observed overlapping bars are never reconstruction targets.
Training uses observed histories (teacher forcing), not generated guesses.

Each new bar is predicted as categorical states for the 130 features, not an
exact raw price or a single enormous word-vocabulary ID. Cross-entropy excludes
unavailable continuous targets; binary and direction vocabularies exclude
impossible categories. Validation masks targets from earlier partitions,
even when historical input context overlaps training. The maximum forecast
horizon must cover the patch stride so target purging also protects pretraining.

`--pretrain-epochs 10` sets the pretraining cap; `--pretrain-patience 3` controls
validation early stopping. `--pretrain-learning-rate` defaults to the forecast
learning rate. Best pretraining weights are restored before fine-tuning with a
fresh optimizer. Causal attention remains enabled during forecast fine-tuning
and inference. The existing forecast tasks and calibration remain unchanged.
Use `--pretrain-epochs 0` for outcome-only quantized training; numeric models
default to zero pretraining epochs.

`pretraining_checkpoint.pt` and `pretraining_report.json` preserve the
pretraining stage separately. Reports compare next-state accuracy against
copying the last observed state, separately for core price/candle features,
RSI/MACD, and all features. High indicator/flag accuracy is not evidence of
profitable directional forecasting. Artifact version 6 records causal
pretraining; versions 1-5 retain their original inference behavior.

The lookback still limits visible history: autoregression changes the learning
objective, not the context capacity. Prefixes in each phrase grow from five
through 149 observed bars. The model learns shared patterns across examples,
but does not retain per-stock hidden state between windows. Higher-timeframe
features remain compressed context from before the explicit window.

Confirmed swing pivots require bars on both sides. A pivot is exposed only at
its confirmation time, not backdated to the peak/trough. Confirmation radii
are 2 local bars, 3 day-scale bars, and 2/5/21 daily sessions for week/month/year.
Unavailable structure is explicitly indicated, not filled with future pivots.
Yearly context needs over 252 completed sessions plus feature/sequence warmup.
ATR uses a trailing 14-bar mean true range with a one-basis-point price floor.

For each horizon, the model learns three tasks:

1. **Future MA deviation:** `(future_close - future_available_EMA) / origin_ATR`.
   This is a regression point estimate in ATR units, not a calibrated interval.
2. **First meaningful move:** which fixed barrier around the origin close is
   reached first: up `+move_atr * origin_ATR`, down `-move_atr * origin_ATR`, or
   neither before the horizon. An opening gap beyond a barrier resolves order;
   otherwise a bar hitting both barriers is ambiguous and excluded from this
   task's loss/evaluation. A move followed by reversal keeps its first-hit label.
    This evaluation is conditional on unambiguous paths; excluding volatile
    ambiguous bars can bias the apparent accuracy and deployed probabilities.
3. **Trend break:** whether a future close crosses a frozen origin break level
   during the horizon. The trend uses confirmed reference-scale structure,
   falling back to EMA slope when its magnitude is at least 0.05 origin ATR.
   The rising break level is `max(origin_EMA, known_support) - buffer * ATR`;
   the falling level is `min(origin_EMA, known_resistance) + buffer * ATR`.
   Missing swing levels use the EMA. If price is already beyond that level or
   no direction exists, the trend is inactive: break labels are masked and
   inference returns `p_trend_break: null`.

Defaults: `--reference-scale month`, `--move-atr 1`, `--break-buffer-atr 0.5`,
`--confidence 0.6`. The MA reference scale can be local/day/week/month/year.
Labels alone use future observations; every input feature and barrier/ATR
definition is available at the forecast origin. The future EMA target uses
the EMA available at that future forecast time, not a fixed origin EMA.

Training combines Smooth-L1 deviation loss, masked three-class cross-entropy,
and masked binary trend-break loss with equal task weights. Reports compare
move probabilities against training class-prior, trend-conditioned, and
mean-reversion-conditioned baselines. Deviation is compared with carrying
the current residual and predicting zero residual; breaks are compared with
their training prior and never breaking. Reports include class balance and
both all-outcome and directional-only confidence/coverage statistics, so a
confident "none" forecast cannot masquerade as a high-confidence trade.

Move/break probabilities use a separate temperature-calibration period.
Insufficient break-class variation is explicitly flagged as uncalibrated.
Temperature fitting cannot guarantee future calibration or profitable trading.

## Legacy endpoint model

Use `--task endpoint` to reproduce the original target and six-feature input.
Saved version-1 endpoint models load without changing outputs. Earlier version-2
trend models retain their original 85-feature schema. Version-3 models retain
their 102 parent/monthly-context inputs. New version-4 artifacts add the 20
price-only burst/pullback inputs and save their preprocessing configuration.
Version-5 models add RSI/MACD and store categorical bin boundaries and
overlapping-token architecture configuration.
`predict` dispatches by schema without adding new inputs to old weights.

The legacy transformer uses returns, overnight/inter-bar gaps, candle body/range,
close location within the bar, and trailing 20-bar volatility. Its target is
`future_close > origin_close`, with ties counted as not-up. All inputs are derived
from OHLC prices; no volume, news, participant identity, or future data is used.
The encoder sees only the historical lookback window.

## Evaluation and artifacts

Chronological partitions are 60% training, 15% early-stopping validation, 10%
temperature calibration, and 15% final test. In pooled training, these fractions
partition the union of observed timestamps, not each stock's row count.
Labels whose future endpoints cross
a partition boundary are purged. Historical input windows may overlap a boundary:
that history is available at forecast time. Scaling uses training-period data
only. Temperature calibration uses neither training nor test labels. It does
not guarantee that future probabilities remain calibrated.

Each run saves:

- `model.pt` and `metadata.json`: weights, normalization, calibration, configuration.
- `report.json`: split timestamps, learning history, per-task metrics and baselines,
  class distributions, selective coverage/accuracy, and calibration status.
- `test_predictions.csv`: held-out predictions, actual outcomes, and validity masks.

The legacy report compares training-only base-rate, conditional momentum, and
neutral 50/50 baselines. Lower Brier score/log loss/MAE is better. A transformer that
doesn't beat the baselines has not demonstrated incremental forecasting value.
Even beating them on one test period does not establish profitability. This
prototype has no execution simulator, fee/slippage accounting, position sizing,
or trading integration.

Overlapping targets are correlated, so reported counts are not independent
trials and accuracy should not be read as statistical significance. Limited
hourly history, changing regimes, price adjustments that are not point-in-time,
and repeated experiments against the same test period all limit conclusions.
Use a fresh output directory for each experiment; don't tune against test
results. A later prospective paper test and multiple walk-forward periods are
needed before claiming a durable advantage.

Customize with `--horizons 1 3 10`, `--lookback 149`, `--epochs 20`, `--seed 42`,
`--width 128`, `--layers 20`, or `--learning-rate 0.0001`.
The minimum of 32 origins per partition prevents empty evaluations, not
statistically weak ones. More observations do not necessarily mean more
independent information. Legacy `p_not_up` includes exact price ties.

## Tests

```powershell
python -m pytest
python -m ruff check .
```

## Volatility model (next-hour large-move probability)

Predicts the probability that the next hourly move exceeds the trailing 140-bar standard
deviation. It does not predict direction. Features are wave, volatility and statistical states
of completed bars plus the session hour.

```
price-pressure download-many --symbols AAPL XOM ... --frequency hourly --output data\sector_universe\hourly
price-pressure volatility-evaluate --data-dir data\sector_universe\hourly --output runs\volatility_eval
price-pressure volatility-train --data-dir data\sector_universe\hourly --output models\volatility.pkl
price-pressure volatility-predict --model models\volatility.pkl --csv data\sector_universe\hourly\AAPL.csv
```

Walk-forward on 51 stocks in 11 sectors: AUC 0.80 (session hour alone: 0.76). Predictions in the
bottom quintile saw large moves 3.9% of the time, the top quintile 49%. Live next-bar timing
skips weekends but not market holidays.

## Wave-theory direction search

`python -m price_pressure.wave_search data\sector_universe\hourly runs\wave_search` tries five
zigzag scale/window settings, three tree depths and two targets (raw and market-relative
direction). Settings are ranked on folds before 2026-04 and the best is scored once on the
hold-out. Result: no directional skill (hold-out AUC about 0.50, accuracy at the majority baseline).

## Pullback model (research)

`price_pressure.pullback.evaluate(data_dir, output)` walk-forward tests two 3-hour targets relative to the current short wave: a >=1 sigma retracement, and whether a 1 sigma extension comes before a 1 sigma retracement. Retracement is predictable (AUC 0.665), but almost entirely from session hour and volatility (baseline 0.663; wave features add +0.0009 log-loss, interval includes zero). Extension-first is not predictable (AUC 0.51). Results in `runs/pullback/report.json`.
