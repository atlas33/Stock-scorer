# Stock Scorer

Single-page, adjustable stock scoring tool. Open it at https://atlas33.github.io/stock-scorer/

- Everything runs in the browser. There is no server and no build step.
- Tabs: Ranking (the list, market mood from live prices and the position plan), Scout (searches US companies outside the list), Backtest (the score tested on past data), Log (past picks compared with the S&P 500) and Settings (API keys, risk limits, and Advanced: filters, scoring criteria, data and backup tools).
- Scout reads `data/universe.json`, built from free SEC EDGAR data by `scripts/build_universe.py`. A GitHub Actions workflow rebuilds it every Saturday.
- Backtest (`backtest.js`) reads `data/history.json`: SEC reports since 2015 with their filing days, built by `scripts/build_history.py`. It includes companies that have left the market. Prices come from Alpaca in the browser. Past analyst estimates are not available, so those criteria are not tested.
- The 31 built-in stocks take their company figures and next earnings dates from `data/watchlist.json`, built from the same SEC data by `scripts/build_watchlist.py`. A workflow rebuilds it every weekday. Earnings dates are estimates unless the company has announced them (`CONFIRMED` in the script). Analyst estimates are not in SEC data; they were read by hand and expire after 90 days. With a free Alpha Vantage key (entered in Settings, kept in the browser) the page refreshes them about once a week.
- The ranking shows one row per stock: score, the four part scores and the filter result. Price, ADX, RSI, warnings and all values open on tap.
- Settings, Advanced has three weight profiles (Value, Balanced, Quality). Ranking has favorites with a side-by-side comparison, and a research checklist with notes in each stock's detail. Profiles change weights only; Balanced is the default.
- Telegram notifications (optional): `scripts/notify.js` opens the page in headless Chrome every weekday at 12:37 UTC and sends a message when a stock enters the top 10 or its earnings report is at most 7 days away. It uses the page's default settings. It needs the repository secrets `ALPACA_KEY`, `ALPACA_SECRET`, `TELEGRAM_TOKEN` and `TELEGRAM_CHAT_ID`, and does nothing without them. `data/notify-state.json` remembers what was sent. `scripts/test_notify.js` checks it with made-up prices.
- Settings, favorites, notes and the log are saved only in the viewer's own browser.
- API keys (Alpha Vantage, FMP, Alpaca) are entered in Settings and saved only in the viewer's own browser (localStorage). No key or secret is stored in this repository's files; the notification keys are encrypted GitHub Actions secrets.
- The page is not investment advice.
