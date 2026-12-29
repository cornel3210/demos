import numpy as np, pandas as pd, yfinance as yf
from math import sqrt
from price_pressure.gamma_scalp import straddle_delta, bs, HEDGE_COST
from price_pressure.signal_screen import load

t = yf.Ticker("META")
sp = float(t.history(period="1d")["Close"].iloc[-1])
today = pd.Timestamp.today().normalize()
exp = min(t.options, key=lambda e: abs((pd.Timestamp(e) - today).days - 14))
dte = (pd.Timestamp(exp) - today).days
ch = t.option_chain(exp)
K = min(ch.calls.strike, key=lambda k: abs(k - sp))
c, p = ch.calls.set_index("strike").loc[K], ch.puts.set_index("strike").loc[K]
ask = c.ask + p.ask
mid = (c.bid + c.ask + p.bid + p.ask) / 2
iv = (c.impliedVolatility + p.impliedVolatility) / 2
nbd = int(np.busday_count(today.date(), pd.Timestamp(exp).date()))  # trading days (holidays ignored)
nbd -= 1  # Thanksgiving
data, _ = load()
S = data["Close"]["META"].dropna()
r = np.log(S).diff()
rv10, rv20, rv60 = [r.tail(n).std() * sqrt(252) for n in (10, 20, 60)]
print(f"META spot {sp:.2f}  exp {exp} ({dte} zile calendaristice, ~{nbd} zile de tranzactionare)  strike {K}")
print(f"Straddle: ask {ask:.2f} (mid {mid:.2f}) = {ask/sp*100:.2f}% din spot ; IV ATM {iv:.3f}")
print(f"Vol realizata: 10z {rv10:.2f}  20z {rv20:.2f}  60z {rv60:.2f}")
print(f"Break-even la expirare: +/-{ask:.2f} ($) = {ask/sp*100:.1f}%  -> {K-ask:.0f} / {K+ask:.0f}")

rng = np.random.default_rng(3)
N = nbd


def sim(vol, n=4000, df=5, he=1):
    z = rng.standard_t(df, size=(n, N)) / sqrt(df / (df - 2))
    paths = sp * np.exp(np.cumsum(np.hstack([np.zeros((n, 1)), vol / sqrt(252) * z - 0.5 * vol ** 2 / 252]), axis=1))
    out = []
    for q in paths:
        cash, pos = -ask - 0.0, 0.0
        for d in range(N):
            if d % he == 0:
                tgt = -straddle_delta(q[d], K, (N - d) / 252, iv)
                cash -= (tgt - pos) * q[d] + abs(tgt - pos) * q[d] * HEDGE_COST
                pos = tgt
        cash += pos * q[N] + max(q[N] - K, 0) + max(K - q[N], 0)
        out.append(cash)
    return np.array(out) * 100  # $ per contract


print(f"\nPrognoza P&L per contract (1 straddle, delta-hedge zilnic, cost hedge {HEDGE_COST:.2%}, prima la ask)")
for vol in (0.30, 0.36, 0.44, 0.52, 0.60):
    x = sim(vol)
    print(f"vol realizata {vol:.2f}: P(profit) {np.mean(x>0)*100:4.1f}%  medie {x.mean():7.0f}$  mediana {np.median(x):7.0f}$  p5 {np.percentile(x,5):7.0f}$  p95 {np.percentile(x,95):7.0f}$")
print(f"Vol de break-even aprox. (medie≈0): se vede unde mean trece prin 0; IV de piata = {iv:.2f}")
