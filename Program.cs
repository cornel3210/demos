using HtmlAgilityPack;
using Microsoft.Playwright;
using System.Diagnostics;
using System.Speech.Synthesis;

const string LimitsFile = "limits.txt";
const int IntervalSeconds = 15;
const int ChartWindowHours = 6;

// Select data source via command-line argument.
// Usage:  TickScraper.exe [yahoo]
//   (no argument)  → investing.com  (default)
//   yahoo          → Yahoo Finance portfolio (https://finance.yahoo.com/portfolio/p_1/view/v1)
bool useYahoo = args.Any(a => a.Equals("yahoo", StringComparison.OrdinalIgnoreCase));
string sourceName = useYahoo ? "Yahoo Finance" : "investing.com";
ITickScraper scraper = useYahoo ? new YahooFinanceScraper() : new InvestingComScraper();

Console.WriteLine($"[{DateTime.Now:HH:mm:ss}] Source: {sourceName}. Initializing...");
await scraper.InitAsync();
Console.WriteLine($"[{DateTime.Now:HH:mm:ss}] Browser open. Navigate to the portfolio page, then click Start.");

// Main loop waits for this before the first scrape
var startSignal = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
Action onStart = () => startSignal.TrySetResult(true);
Console.CancelKeyPress += (_, e) =>
{
    e.Cancel = true;
    Console.WriteLine("\nStopping...");
    try { scraper.Dispose(); } catch { }
    Process.GetCurrentProcess().Kill();
};

// Chart data: rolling ChartWindowHours window, shared with chart form
var chartData = new Dictionary<string, List<(DateTime Time, decimal Price)>>();
var chartLock = new object();

// CSV buffers: flushed every 100 iterations
var csvBuffers = new Dictionary<string, List<(string Time, decimal Price)>>();

// Launch chart window on background STA thread.
// When the form is closed Application.Run returns — dispose the browser then kill the process.
var chartThread = new Thread(() =>
{
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);
    Application.Run(new PriceChartForm(chartData, chartLock, sourceName, onStart));

    // Run disposal on a thread-pool thread to avoid STA deadlock (no message pump at this point).
    // Give it 4 s; after that kill unconditionally so no finalizer can hang us.
    Task.Run(() => { try { scraper.Dispose(); } catch { } }).Wait(TimeSpan.FromSeconds(4));
    Process.GetCurrentProcess().Kill();
});
chartThread.SetApartmentState(ApartmentState.STA);
chartThread.IsBackground = true;
chartThread.Start();

await startSignal.Task;
Console.WriteLine($"[{DateTime.Now:HH:mm:ss}] Scraping started.");

var iter = 0;
while (true)
{
    iter++;
    try
    {
        var ticks = await scraper.GetTicksAsync();
        var validTicks = ticks.Where(t => t.Tick is not null).ToList();

        if (validTicks.Count == 0)
        {
            Console.WriteLine($"[{DateTime.Now:HH:mm:ss}] No data returned.");
        }
        else
        {
            var now = DateTime.Now;
            var cutoff = now.AddHours(-ChartWindowHours);

            foreach (var (symbol, tick) in validTicks)
            {
                var price = tick!.Last;

                if (!csvBuffers.TryGetValue(symbol, out var buf)) { buf = []; csvBuffers[symbol] = buf; }
                buf.Add(($"{now:HH:mm:ss}", price));

                lock (chartLock)
                    AddToChartBuffer(chartData, symbol, now, price, cutoff);

                var (low, high) = ReadLimits(symbol);
                Console.WriteLine($"[{now:HH:mm:ss}] {symbol,-8} Last={price:N3}  Range=[{low:N3}, {high:N3}]");
                await CheckAndAlert(symbol, symbol, price, low, high);
            }

            if (iter % 100 == 0)
            {
                foreach (var (sym, buf) in csvBuffers)
                {
                    if (buf.Count == 0) continue;
                    File.AppendAllLines($"{sym}.csv", buf.Select(r => $"{r.Time},{r.Price:N3}"));
                    buf.Clear();
                }
            }
        }
    }
    catch (Exception ex)
    {
        Console.WriteLine($"[{DateTime.Now:HH:mm:ss}] Error: {ex.Message}");
    }

    await Task.Delay(TimeSpan.FromSeconds(IntervalSeconds));
}

static void AddToChartBuffer(
    Dictionary<string, List<(DateTime Time, decimal Price)>> data,
    string symbol, DateTime time, decimal price, DateTime cutoff)
{
    if (!data.TryGetValue(symbol, out var list)) { list = []; data[symbol] = list; }
    list.Add((time, price));
    int remove = 0;
    while (remove < list.Count && list[remove].Time < cutoff) remove++;
    if (remove > 0) list.RemoveRange(0, remove);
}

static (decimal low, decimal high) ReadLimits(string symbol)
{
    var lines = File.ReadAllLines(LimitsFile);
    decimal low = 0, high = decimal.MaxValue;
    var prefix = symbol + ".";
    foreach (var line in lines)
    {
        var parts = line.Split('=');
        if (parts.Length != 2) continue;
        var key = parts[0].Trim();
        var val = decimal.Parse(parts[1].Trim(), System.Globalization.CultureInfo.InvariantCulture);
        if (key.Equals(prefix + "low",  StringComparison.OrdinalIgnoreCase)) low  = val;
        if (key.Equals(prefix + "high", StringComparison.OrdinalIgnoreCase)) high = val;
    }
    return (low, high);
}

static void WriteLimits(string symbol, decimal low, decimal high)
{
    var lines = File.Exists(LimitsFile) ? File.ReadAllLines(LimitsFile).ToList() : [];
    var prefix = symbol + ".";

    void SetLine(string key, decimal value)
    {
        var fullKey = prefix + key;
        var newLine = $"{fullKey}={value.ToString(System.Globalization.CultureInfo.InvariantCulture)}";
        var idx = lines.FindIndex(l => l.Split('=')[0].Trim().Equals(fullKey, StringComparison.OrdinalIgnoreCase));
        if (idx >= 0) lines[idx] = newLine;
        else lines.Add(newLine);
    }

    SetLine("low",  low);
    SetLine("high", high);
    File.WriteAllLines(LimitsFile, lines);
}

static async Task CheckAndAlert(string symbol, string displayName, decimal lastVal, decimal low, decimal high)
{
    if (lastVal >= low && lastVal <= high) return;

    decimal delta = high - low;
    string direction = lastVal < low ? "BELOW LOW" : "ABOVE HIGH";

    Console.WriteLine($"*** ALERT: {symbol} {lastVal:N3} is {direction} [{low:N3}, {high:N3}] ***");
    var freq = lastVal < low ? 500 : 1000;
    for (int i = 0; i < 3; i++)
    {
#pragma warning disable CA1416 // Validate platform compatibility
        Console.Beep(freq, 400);
#pragma warning restore CA1416 // Validate platform compatibility
        await Task.Delay(100);
    }

    string speechText = lastVal < low
        ? $"{displayName} below limit. Value is {lastVal:N2}."
        : $"{displayName} above limit. Value is {lastVal:N2}.";
#pragma warning disable CA1416 // Validate platform compatibility
    using var synth = new SpeechSynthesizer();
    synth.Speak(speechText);
#pragma warning restore CA1416 // Validate platform compatibility

    if (lastVal < low) { low -= delta / 2; high -= delta / 2; }
    else               { low += delta / 2; high += delta / 2; }

    WriteLimits(symbol, low, high);
    Console.WriteLine($"    {symbol} limits updated to [{low:N3}, {high:N3}]");
}


public record FuturesTick(
    string Name,
    string Month,
    decimal Last,
    decimal Change,
    decimal ChangePercent,
    decimal High,
    decimal Low,
    string LastUpdated
);

// ── scraper interface ──────────────────────────────────────────────────────────
public interface ITickScraper : IDisposable
{
    Task InitAsync();
    Task<List<(string Symbol, FuturesTick? Tick)>> GetTicksAsync();
}

public class PriceChartForm : Form
{
    // ── colours ───────────────────────────────────────────────────
    private static readonly System.Drawing.Color C_Bg     = System.Drawing.Color.FromArgb(25, 25, 35);
    private static readonly System.Drawing.Color C_Header = System.Drawing.Color.FromArgb(35, 35, 48);
    private static readonly System.Drawing.Color C_Grid   = System.Drawing.Color.FromArgb(45, 255, 255, 255);
    private static readonly System.Drawing.Color C_Axis   = System.Drawing.Color.FromArgb(160, 160, 160);
    private static readonly System.Drawing.Color C_Border = System.Drawing.Color.FromArgb(70, 70, 80);
    private static readonly System.Drawing.Color C_Bar    = System.Drawing.Color.FromArgb(64, 158, 255);
    private static readonly System.Drawing.Color C_Bull   = System.Drawing.Color.FromArgb(0, 200, 100);
    private static readonly System.Drawing.Color C_Bear   = System.Drawing.Color.FromArgb(220, 60, 60);
    private static readonly System.Drawing.Color C_Wick   = System.Drawing.Color.FromArgb(180, 180, 180);

    // ── state ─────────────────────────────────────────────────────
    private readonly Dictionary<string, List<(DateTime Time, decimal Price)>> _data;
    private readonly object _lock;
    private readonly PictureBox _canvas;
    private readonly ComboBox _symbolSelector;
    private readonly HScrollBar _hScrollBar;
    private DateTime _tickViewStart = DateTime.MinValue;
    private string _view = "Tick";
    private bool _autoScrollCandles = true;

    // ── construction ──────────────────────────────────────────────
    public PriceChartForm(
        Dictionary<string, List<(DateTime Time, decimal Price)>> data,
        object dataLock,
        string sourceName,
        Action? onStart = null)
    {
        _data = data;
        _lock = dataLock;

        Text = $"TickScraper — {sourceName}";
        Size = new System.Drawing.Size(1000, 580);
        MinimumSize = new System.Drawing.Size(700, 400);

        // header bar
        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = 38,
            BackColor = C_Header,
        };

        // source label (read-only display of the active source)
        var sourceLabel = new Label
        {
            Text = sourceName,
            ForeColor = System.Drawing.Color.FromArgb(130, 170, 255),
            Font = new System.Drawing.Font("Segoe UI", 9f, System.Drawing.FontStyle.Italic),
            Left = 8, Top = 11,
            AutoSize = true,
        };
        header.Controls.Add(sourceLabel);

        // symbol selector (dynamically populated from chart data as ticks arrive)
        _symbolSelector = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            Font = new System.Drawing.Font("Segoe UI", 10f),
            Width = 90, Left = sourceLabel.Left + 140, Top = 6,
        };
        _symbolSelector.SelectedIndexChanged += (_, _) =>
        {
            _tickViewStart = DateTime.MinValue;
            _autoScrollCandles = true;
            RefreshChart();
        };
        header.Controls.Add(_symbolSelector);

        // view radio buttons: Tick | 1m | 5m | 15m | 30m
        int rbX = sourceLabel.Left + 242;
        foreach (var (label, view) in new[] { ("Tick","Tick"),("1m","1m"),("5m","5m"),("15m","15m"),("30m","30m") })
        {
            var rb = new RadioButton
            {
                Text = label,
                Checked = view == "Tick",
                ForeColor = System.Drawing.Color.White,
                Font = new System.Drawing.Font("Segoe UI", 10f),
                Left = rbX, Top = 8,
                AutoSize = true,
            };
            var capturedView = view;
            rb.CheckedChanged += (s, _) =>
            {
                if (((RadioButton)s!).Checked)
                {
                    if (capturedView == "Tick") _tickViewStart = DateTime.MinValue;
                    _view = capturedView;
                    _autoScrollCandles = true;
                    RefreshChart();
                }
            };
            header.Controls.Add(rb);
            rbX += 65;
        }

        _hScrollBar = new HScrollBar
        {
            Dock    = DockStyle.Bottom,
            Height  = 18,
            Minimum = 0,
            Maximum = 0,
            Visible = false,
        };
        _hScrollBar.Scroll += (s, e) =>
        {
            var sb = (HScrollBar)s!;
            int maxVal = Math.Max(0, sb.Maximum - sb.LargeChange + 1);
            _autoScrollCandles = sb.Value >= maxVal;
            RefreshChart();
        };

        _canvas = new PictureBox { Dock = DockStyle.Fill };
        Controls.Add(_canvas);
        Controls.Add(_hScrollBar);

        if (onStart != null)
        {
            var startPanel = new Panel
            {
                Dock      = DockStyle.Top,
                Height    = 36,
                BackColor = System.Drawing.Color.FromArgb(28, 28, 42),
            };

            var startBtn = new Button
            {
                Text      = "▶ Start",
                Font      = new System.Drawing.Font("Segoe UI", 9f, System.Drawing.FontStyle.Bold),
                Left      = 8, Top = 6, Width = 80, Height = 24,
                FlatStyle = FlatStyle.Flat,
                ForeColor = System.Drawing.Color.White,
                BackColor = System.Drawing.Color.FromArgb(30, 140, 60),
            };
            startBtn.FlatAppearance.BorderColor = System.Drawing.Color.FromArgb(50, 180, 80);
            startBtn.Click += (_, _) =>
            {
                startBtn.Enabled   = false;
                startBtn.Text      = "Scraping";
                startBtn.BackColor = System.Drawing.Color.FromArgb(20, 90, 40);
                onStart.Invoke();
            };

            startPanel.Controls.Add(startBtn);
            Controls.Add(startPanel);
        }

        Controls.Add(header);   // last → docks on top

        var timer = new System.Windows.Forms.Timer { Interval = 5_000 };
        timer.Tick += (_, _) => { SyncSymbolSelector(); RefreshChart(); };
        timer.Start();

        Load   += (_, _) => RefreshChart();
        Resize += (_, _) => RefreshChart();
    }

    // ── keep symbol selector in sync with available chart data ────
    private void SyncSymbolSelector()
    {
        string[] keys;
        lock (_lock)
            keys = _data.Keys.OrderBy(k => k).ToArray();

        if (keys.Length == 0) return;

        var current = _symbolSelector.Items.Cast<object>().Select(o => o.ToString()!).ToArray();
        if (keys.SequenceEqual(current)) return;

        var selected = _symbolSelector.SelectedItem?.ToString();
        _symbolSelector.Items.Clear();
        foreach (var k in keys) _symbolSelector.Items.Add(k);

        var idx = selected != null ? Array.IndexOf(keys, selected) : -1;
        _symbolSelector.SelectedIndex = idx >= 0 ? idx : 0;
    }

    // ── dispatch ──────────────────────────────────────────────────
    private void RefreshChart()
    {
        var symbol = _symbolSelector.SelectedItem?.ToString();
        if (string.IsNullOrEmpty(symbol)) { RenderWaiting("—"); return; }

        List<(DateTime Time, decimal Price)> points;
        lock (_lock)
        {
            if (!_data.TryGetValue(symbol, out var raw) || raw.Count == 0)
            { RenderWaiting(symbol); return; }
            points = [.. raw];
        }

        if (_view == "Tick")
            RenderTickBars(symbol, points);
        else
            RenderCandlesticks(symbol, points, _view switch { "1m" => 1, "5m" => 5, "15m" => 15, _ => 30 });
    }

    // ── tick bar chart ────────────────────────────────────────────
    private void RenderTickBars(string symbol, List<(DateTime Time, decimal Price)> points)
    {
        int w = _canvas.Width, h = _canvas.Height;
        if (w < 10 || h < 10) return;
        _hScrollBar.Visible = false;

        const int mL = 70, mR = 16, mT = 42, mB = 34;
        const int barW = 3, gap = 2, stride = barW + gap;
        var plot = new System.Drawing.Rectangle(mL, mT, w - mL - mR, h - mT - mB);
        int barsPerView = plot.Width / stride;

        if (_tickViewStart == DateTime.MinValue && points.Count > 0)
            _tickViewStart = points[0].Time;

        var visible = points.Where(p => p.Time >= _tickViewStart).ToList();
        while (visible.Count > barsPerView)
        {
            _tickViewStart = _tickViewStart.AddMinutes(5);
            visible = points.Where(p => p.Time >= _tickViewStart).ToList();
        }

        var bmp = new System.Drawing.Bitmap(w, h);
        using var g = System.Drawing.Graphics.FromImage(bmp);
        g.Clear(C_Bg);

        if (visible.Count == 0) { SwapImage(bmp); return; }

        double pMin = (double)visible.Min(p => p.Price);
        double pMax = (double)visible.Max(p => p.Price);
        if (pMin == pMax) { pMin -= 0.5; pMax += 0.5; }
        double pad = (pMax - pMin) * 0.08;
        pMin -= pad; pMax += pad;

        float ToY(double p) =>
            plot.Bottom - (float)((p - pMin) / (pMax - pMin)) * plot.Height;

        DrawPriceGrid(g, plot, pMin, pMax, ToY);

        using var gridPen  = new System.Drawing.Pen(C_Grid);
        using var axisFont = new System.Drawing.Font("Consolas", 8f);
        using var axBrush  = new System.Drawing.SolidBrush(C_Axis);
        for (int i = 0; i < visible.Count; i++)
        {
            var t = visible[i].Time;
            if (t.Second < 15 && t.Minute % 5 == 0)
            {
                float x = plot.Left + i * stride + barW / 2f;
                g.DrawLine(gridPen, x, plot.Top, x, plot.Bottom);
                var lbl = t.ToString("HH:mm");
                var sz  = g.MeasureString(lbl, axisFont);
                g.DrawString(lbl, axisFont, axBrush, x - sz.Width / 2, plot.Bottom + 2);
            }
        }

        using var barBrush = new System.Drawing.SolidBrush(C_Bar);
        for (int i = 0; i < visible.Count; i++)
        {
            float barH = (float)((double)(visible[i].Price - (decimal)pMin) /
                                 (pMax - pMin)) * plot.Height;
            float x    = plot.Left + i * stride;
            g.FillRectangle(barBrush, x, plot.Bottom - barH, barW, barH);
        }

        DrawBorderAndTitle(g, plot, w, $"{symbol}  {visible[^1].Price:N3}  — Tick");
        SwapImage(bmp);
    }

    // ── candlestick chart ─────────────────────────────────────────
    private void RenderCandlesticks(string symbol,
        List<(DateTime Time, decimal Price)> points, int periodMinutes)
    {
        int w = _canvas.Width, h = _canvas.Height;
        if (w < 10 || h < 10) return;

        var allCandles = BuildCandles(points, TimeSpan.FromMinutes(periodMinutes));

        var bmp = new System.Drawing.Bitmap(w, h);
        using var g = System.Drawing.Graphics.FromImage(bmp);
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.Clear(C_Bg);

        if (allCandles.Count == 0) { _hScrollBar.Visible = false; SwapImage(bmp); return; }

        const int mL = 70, mR = 16, mT = 42, mB = 34;
        const int bodyW = 12, bodyGap = 4, stride = bodyW + bodyGap;
        var plot = new System.Drawing.Rectangle(mL, mT, w - mL - mR, h - mT - mB);

        int candlesPerView = Math.Max(1, plot.Width / stride);
        int maxScroll      = Math.Max(0, allCandles.Count - candlesPerView);

        _hScrollBar.Visible    = maxScroll > 0;
        _hScrollBar.LargeChange = Math.Max(1, candlesPerView);
        _hScrollBar.Maximum     = Math.Max(0, allCandles.Count - 1);

        if (_autoScrollCandles)
            _hScrollBar.Value = maxScroll;
        else
            _hScrollBar.Value = Math.Min(_hScrollBar.Value, maxScroll);

        int startIdx = _hScrollBar.Value;
        var candles  = allCandles.Skip(startIdx).Take(candlesPerView).ToList();

        double pMin = (double)candles.Min(c => c.L);
        double pMax = (double)candles.Max(c => c.H);
        if (pMin == pMax) { pMin -= 0.5; pMax += 0.5; }
        double pad = (pMax - pMin) * 0.08;
        pMin -= pad; pMax += pad;

        float ToY(double p) =>
            plot.Bottom - (float)((p - pMin) / (pMax - pMin)) * plot.Height;

        DrawPriceGrid(g, plot, pMin, pMax, ToY);

        using var bullBrush = new System.Drawing.SolidBrush(C_Bull);
        using var bearBrush = new System.Drawing.SolidBrush(C_Bear);
        using var wickPen   = new System.Drawing.Pen(C_Wick, 1f);
        using var axisFont  = new System.Drawing.Font("Consolas", 8f);
        using var axBrush   = new System.Drawing.SolidBrush(C_Axis);

        for (int i = 0; i < candles.Count; i++)
        {
            var c  = candles[i];
            float bx = plot.Left + i * stride;
            float cx = bx + bodyW / 2f;
            float oY = ToY((double)c.O);
            float cY = ToY((double)c.C);
            float hY = ToY((double)c.H);
            float lY = ToY((double)c.L);

            g.DrawLine(wickPen, cx, hY, cx, lY);

            float bodyTop = Math.Min(oY, cY);
            float bodyH   = Math.Max(1f, Math.Abs(cY - oY));
            g.FillRectangle(c.C >= c.O ? bullBrush : bearBrush, bx, bodyTop, bodyW, bodyH);

            if (i % 5 == 0)
            {
                var lbl = c.Open.ToString("HH:mm");
                var sz  = g.MeasureString(lbl, axisFont);
                g.DrawString(lbl, axisFont, axBrush, cx - sz.Width / 2, plot.Bottom + 2);
            }
        }

        DrawBorderAndTitle(g, plot, w,
            $"{symbol}  {candles[^1].C:N3}  — {periodMinutes}m candles");
        SwapImage(bmp);
    }

    // ── shared GDI helpers ────────────────────────────────────────
    private static void DrawPriceGrid(
        System.Drawing.Graphics g, System.Drawing.Rectangle plot,
        double pMin, double pMax, Func<double, float> toY)
    {
        using var gridPen  = new System.Drawing.Pen(C_Grid);
        using var axFont   = new System.Drawing.Font("Consolas", 8f);
        using var axBrush  = new System.Drawing.SolidBrush(C_Axis);
        for (int i = 0; i <= 5; i++)
        {
            double price = pMin + (pMax - pMin) * i / 5.0;
            float  y     = toY(price);
            g.DrawLine(gridPen, plot.Left, y, plot.Right, y);
            var lbl = $"{price:N2}";
            var sz  = g.MeasureString(lbl, axFont);
            g.DrawString(lbl, axFont, axBrush, plot.Left - sz.Width - 4, y - sz.Height / 2);
        }
    }

    private static void DrawBorderAndTitle(
        System.Drawing.Graphics g, System.Drawing.Rectangle plot, int formW, string title)
    {
        using var borderPen  = new System.Drawing.Pen(C_Border);
        using var titleFont  = new System.Drawing.Font("Segoe UI", 12f, System.Drawing.FontStyle.Bold);
        using var titleBrush = new System.Drawing.SolidBrush(System.Drawing.Color.White);
        g.DrawRectangle(borderPen, plot);
        g.DrawString(title, titleFont, titleBrush, plot.Left, 8);
    }

    // ── OHLC aggregation ──────────────────────────────────────────
    private record Candle(DateTime Open, decimal O, decimal H, decimal L, decimal C);

    private static List<Candle> BuildCandles(
        List<(DateTime Time, decimal Price)> ticks, TimeSpan period)
    {
        return ticks
            .GroupBy(t => new DateTime(t.Time.Ticks / period.Ticks * period.Ticks))
            .OrderBy(g => g.Key)
            .Select(g => new Candle(
                Open: g.Key,
                O: g.First().Price,
                H: g.Max(t => t.Price),
                L: g.Min(t => t.Price),
                C: g.Last().Price))
            .ToList();
    }

    // ── waiting screen ────────────────────────────────────────────
    private void RenderWaiting(string symbol)
    {
        int w = _canvas.Width, h = _canvas.Height;
        if (w < 10 || h < 10) return;
        var bmp = new System.Drawing.Bitmap(w, h);
        using var g = System.Drawing.Graphics.FromImage(bmp);
        g.Clear(C_Bg);
        using var font  = new System.Drawing.Font("Segoe UI", 14f);
        using var brush = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(110, 110, 120));
        var msg = $"{symbol} — waiting for data…";
        var sz  = g.MeasureString(msg, font);
        g.DrawString(msg, font, brush, (w - sz.Width) / 2f, (h - sz.Height) / 2f);
        SwapImage(bmp);
    }

    private void SwapImage(System.Drawing.Bitmap bmp)
    {
        var old = _canvas.Image;
        _canvas.Image = bmp;
        old?.Dispose();
    }
}

// ── investing.com scraper ──────────────────────────────────────────────────────
public class InvestingComScraper : ITickScraper
{
    private const string Url = "https://www.investing.com/commodities/real-time-futures";
    private static readonly string ProfileDir =
        Path.Combine(AppContext.BaseDirectory, "profiles", "investing");

    private IPlaywright?    _playwright;
    private IBrowserContext? _context;
    private IPage?           _page;

    public async Task InitAsync()
    {
        Directory.CreateDirectory(ProfileDir);
        _playwright = await Playwright.CreateAsync();

        // LaunchPersistentContextAsync keeps cookies/session on disk across runs
        _context = await _playwright.Chromium.LaunchPersistentContextAsync(
            ProfileDir,
            new BrowserTypeLaunchPersistentContextOptions
            {
                Headless             = false,
                ExecutablePath       = @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                Args                 = ["--disable-blink-features=AutomationControlled"],
                IgnoreDefaultArgs    = ["--enable-automation"],
                Locale               = "en-US",
            });

        // Hide the webdriver flag that sites use to detect automation
        await _context.AddInitScriptAsync(
            "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})");

        _page = _context.Pages.FirstOrDefault() ?? await _context.NewPageAsync();
        await _page.RouteAsync("**/*.{png,jpg,jpeg,gif,webp,woff,woff2}", r => r.AbortAsync());
        // No auto-navigation — user navigates manually to the portfolio page, then clicks Start
    }

    public async Task<List<(string Symbol, FuturesTick? Tick)>> GetTicksAsync()
    {
        if (_page is null) throw new InvalidOperationException("Call InitAsync first.");
        var html  = await _page.ContentAsync();
        var ticks = ParseHtml(html);
        return ticks.Select(t => (t.Month, (FuturesTick?)t)).ToList();
    }

    // Parses the investing.com portfolio page (table.js-portfolio-tbl).
    // Cells are identified by data-column-name attributes, not column position.
    private static List<FuturesTick> ParseHtml(string html)
    {
        var doc = new HtmlAgilityPack.HtmlDocument();
        doc.LoadHtml(html);

        var table = doc.DocumentNode
            .SelectSingleNode("//table[contains(@class,'js-portfolio-tbl')]");

        if (table is null)
            throw new InvalidOperationException(
                "Portfolio table not found. Make sure you are on the investing.com portfolio page.");

        // Only rows that represent instruments (have data-pair-id)
        var rows = table.SelectNodes(".//tbody/tr[@data-pair-id]");
        if (rows is null) return [];

        var results = new List<FuturesTick>();

        foreach (var row in rows)
        {
            // Name: text of <a> inside td[data-column-name="name"]
            var nameNode = row.SelectSingleNode(".//td[@data-column-name='name']//a");
            var name     = nameNode != null ? GetText(nameNode) : "";
            if (string.IsNullOrWhiteSpace(name)) continue;

            // Symbol: title attr of <a> in the symbol cell; fall back to link text, then to name
            var symNode = row.SelectSingleNode(".//td[@data-column-name='symbol']//a");
            var symbol  = symNode?.GetAttributeValue("title", "").Trim();
            if (string.IsNullOrWhiteSpace(symbol)) symbol = symNode != null ? GetText(symNode) : "";
            if (string.IsNullOrWhiteSpace(symbol)) symbol = name;

            decimal Col(string col) =>
                ParseDecimal(GetText(
                    row.SelectSingleNode($".//td[@data-column-name='{col}']") ?? row));

            string ColStr(string col) =>
                GetText(row.SelectSingleNode($".//td[@data-column-name='{col}']") ?? row);

            results.Add(new FuturesTick(
                Name:          name,
                Month:         symbol,
                Last:          Col("last"),
                Change:        Col("chg"),
                ChangePercent: Col("chgpercent"),
                High:          Col("high"),
                Low:           Col("low"),
                LastUpdated:   ColStr("time")
            ));
        }

        return results;
    }

    private static string GetText(HtmlNode node) =>
        HtmlEntity.DeEntitize(node.InnerText).Trim();

    private static decimal ParseDecimal(string raw)
    {
        var cleaned = raw
            .Replace(",", "")
            .Replace("%", "")
            .Replace("(", "-")
            .Replace(")", "")
            .Trim();

        return decimal.TryParse(cleaned,
            System.Globalization.NumberStyles.Any,
            System.Globalization.CultureInfo.InvariantCulture,
            out var result) ? result : 0m;
    }

    public void Dispose()
    {
        _context?.CloseAsync().GetAwaiter().GetResult();
        _playwright?.Dispose();
    }
}

// ── Yahoo Finance portfolio scraper ───────────────────────────────────────────
// Usage: TickScraper.exe yahoo
// Reads all holdings from https://finance.yahoo.com/portfolio/p_1/view/v1.
// The browser opens in headed mode — sign in to Yahoo Finance if prompted.
public class YahooFinanceScraper : ITickScraper
{
    private const string Url = "https://finance.yahoo.com/portfolio/p_0/view/v1";

    private static readonly string ProfileDir =
        Path.Combine(AppContext.BaseDirectory, "profiles", "yahoo");

    private IPlaywright?     _playwright;
    private IBrowserContext? _context;
    private IPage?           _page;

    public async Task InitAsync()
    {
        Directory.CreateDirectory(ProfileDir);
        _playwright = await Playwright.CreateAsync();

        _context = await _playwright.Chromium.LaunchPersistentContextAsync(
            ProfileDir,
            new BrowserTypeLaunchPersistentContextOptions
            {
                Headless          = false,
                ExecutablePath    = @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                Args              = ["--disable-blink-features=AutomationControlled"],
                IgnoreDefaultArgs = ["--enable-automation"],
                Locale            = "en-US",
            });

        await _context.AddInitScriptAsync(
            "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})");

        _page = _context.Pages.FirstOrDefault() ?? await _context.NewPageAsync();
        await _page.RouteAsync("**/*.{png,jpg,jpeg,gif,webp,woff,woff2}", r => r.AbortAsync());

        await _page.GotoAsync(Url, new PageGotoOptions { WaitUntil = WaitUntilState.DOMContentLoaded });

        // Wait up to 2 minutes — user may need to sign in to Yahoo Finance in the browser window,
        // then the portfolio table (which has a "Symbol" header) must appear.
        await _page.WaitForFunctionAsync(
            "() => [...document.querySelectorAll('table thead th')]" +
            "      .some(th => th.textContent.trim().toLowerCase().includes('symbol'))",
            null,
            new PageWaitForFunctionOptions { Timeout = 120_000 });
    }

    public async Task<List<(string Symbol, FuturesTick? Tick)>> GetTicksAsync()
    {
        if (_page is null) throw new InvalidOperationException("Call InitAsync first.");

        var html = await _page.ContentAsync();
        var ticks = ParseHtml(html);
        return ticks.Select(t => (t.Month, (FuturesTick?)t)).ToList();
    }

    private static List<FuturesTick> ParseHtml(string html)
    {
        var doc = new HtmlAgilityPack.HtmlDocument();
        doc.LoadHtml(html);

        // Find the portfolio table — identified by having a "Symbol" or "Ticker" column header
        HtmlNode? portfolioTable = null;
        var tables = doc.DocumentNode.SelectNodes("//table");
        if (tables != null)
        {
            foreach (var tbl in tables)
            {
                var ths = tbl.SelectNodes(".//thead/tr/th");
                if (ths != null && ths.Any(h =>
                    GetText(h).Contains("Symbol", StringComparison.OrdinalIgnoreCase) ||
                    GetText(h).Contains("Ticker", StringComparison.OrdinalIgnoreCase)))
                {
                    portfolioTable = tbl;
                    break;
                }
            }
        }

        if (portfolioTable is null)
            throw new InvalidOperationException(
                "Portfolio table not found. Make sure you are signed in to Yahoo Finance.");

        var rows = portfolioTable.SelectNodes(".//tbody/tr");
        if (rows is null) return [];

        var headers = portfolioTable
            .SelectNodes(".//thead/tr/th")
            ?.Select((n, i) => (Text: GetText(n).ToLowerInvariant(), Index: i))
            .ToList() ?? [];

        int Idx(params string[] candidates) =>
            headers.FirstOrDefault(h => candidates.Any(c => h.Text.Contains(c))).Index;

        int iSymbol = Idx("symbol", "ticker");
        int iName   = Idx("name", "company");
        int iLast   = Idx("last price", "last", "price", "current");
        int iChange = Idx("change");
        int iChgPct = Idx("% change", "chg%", "%");
        int iHigh   = Idx("high");
        int iLow    = Idx("low");
        int iTime   = Idx("market time", "time");

        var results = new List<FuturesTick>();

        foreach (var row in rows)
        {
            var cells = row.SelectNodes("td");
            if (cells is null || cells.Count < 2) continue;

            T Cell<T>(int idx, Func<string, T> parse, T fallback) =>
                idx >= 0 && idx < cells.Count ? parse(GetText(cells[idx])) : fallback;

            var symbol = Cell(iSymbol, s => s, "").Trim();
            if (string.IsNullOrWhiteSpace(symbol)) continue;

            results.Add(new FuturesTick(
                Name:          Cell(iName,   s => s,       symbol),
                Month:         symbol,
                Last:          Cell(iLast,   ParseDecimal, 0m),
                Change:        Cell(iChange, ParseDecimal, 0m),
                ChangePercent: Cell(iChgPct, ParseDecimal, 0m),
                High:          Cell(iHigh,   ParseDecimal, 0m),
                Low:           Cell(iLow,    ParseDecimal, 0m),
                LastUpdated:   Cell(iTime,   s => s,       "")
            ));
        }

        return results;
    }

    private static string GetText(HtmlNode node) =>
        HtmlEntity.DeEntitize(node.InnerText).Trim();

    private static decimal ParseDecimal(string raw)
    {
        var cleaned = raw
            .Replace(",", "")
            .Replace("%", "")
            .Replace("(", "-")
            .Replace(")", "")
            .Trim();

        return decimal.TryParse(cleaned,
            System.Globalization.NumberStyles.Any,
            System.Globalization.CultureInfo.InvariantCulture,
            out var result) ? result : 0m;
    }

    public void Dispose()
    {
        _context?.CloseAsync().GetAwaiter().GetResult();
        _playwright?.Dispose();
    }
}
