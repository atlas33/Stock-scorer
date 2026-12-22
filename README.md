# Stock Scorer

Single-page, adjustable stock scoring tool. Open it at https://atlas33.github.io/stock-scorer/

- Everything runs in the browser. There is no server and no build step.
- Sections: Market (mood from live prices), Scout (searches US companies outside the list), Filters, Scoring criteria, Risk (position limits) and Log (past picks compared with the S&P 500).
- Scout reads `data/universe.json`, built from free SEC EDGAR data by `scripts/build_universe.py`. A GitHub Actions workflow rebuilds it every Saturday.
- Settings and the log are saved only in the viewer's own browser.
- API keys (Alpha Vantage, FMP, Alpaca) are entered in the gear menu and saved only in the viewer's own browser (localStorage). No key or secret is stored in this repository.
- The page is not investment advice.
