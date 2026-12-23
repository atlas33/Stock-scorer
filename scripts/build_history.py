#!/usr/bin/env python3
"""Build data/history.json for the Backtest section from the free SEC EDGAR APIs.

For every 10-K and 10-Q filed since 2015 it computes the same figures as
build_universe.py, but only from facts that were already filed on that day, so
a test month never sees a later report or a later correction.

Companies that no longer trade are included: SEC drops their ticker, but the
file name of their last report usually starts with it (twtr-20220630.htm).

Usage: python3 scripts/build_history.py [--cik N ...] [--cache DIR] [--out FILE]
A full run takes about an hour. --cache keeps the downloads for a second run.
"""
import argparse
import gzip
import json
import os
import re
import sys
from collections import Counter
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from datetime import date, timedelta
from functools import lru_cache

import build_universe as U

FIRST = "2015-07-01"      # the first test month needs reports from the months before it
MIN_FLOAT = 500e6         # largest reported public float; smaller companies never reach a $2B market cap
REPORTS = ("10-K", "10-Q", "10-KT", "10-QT")
FIELDS = ["filed", "end", "sh", "ni", "fcf", "ebitda", "debt", "cash", "tl", "z0", "roic", "cagr", "pio", "opm", "dil", "ic"]
U.REV += ["SalesRevenueGoodsNet", "RegulatedAndUnregulatedOperatingRevenue"]    # used before 2018
TAGS = set(U.REV + U.OCF + U.CAPEX + U.NI + U.DA + U.INT + U.PRETAX + U.COGS + U.EQ + U.CASH + U.STI + [
    "OperatingIncomeLoss", "GrossProfit", "IncomeTaxExpenseBenefit", "Assets", "AssetsCurrent", "LiabilitiesCurrent",
    "LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations", "DebtCurrent",
    "LongTermDebtCurrent", "ShortTermBorrowings", "CommercialPaper", "DebtInstrumentCarryingAmount",
    "ConvertibleNotesPayable", "WeightedAverageNumberOfDilutedSharesOutstanding",
    "WeightedAverageNumberOfSharesOutstandingBasic", "WeightedAverageNumberOfShareOutstandingBasicAndDiluted",
    "EarningsPerShareDiluted", "Liabilities",
    "RetainedEarningsAccumulatedDeficit"])

U.D = lru_cache(maxsize=None)(U.D)    # the same few thousand dates are parsed millions of times


class Known(U.Facts):
    """Facts filed up to one day. Tag lookups are remembered because each snapshot repeats them."""
    def __init__(self, g, day):
        self.g = {t: {"units": {u: [x for x in rows if x["filed"] <= day] for u, rows in v["units"].items()}}
                  for t, v in g.items()}
        self.memo = {}

    def items(self, tag, unit="USD"):
        k = (tag, unit)
        if k not in self.memo:
            self.memo[k] = self.merged if tag is None else super().items(tag, unit)
        return self.memo[k]

    def ttm(self, tags, end, unit="USD"):
        """Many companies changed tags between two years, for example with the 2018 revenue rules.
        When no single tag covers the 12 months, combine them: for each period the first tag that has it."""
        v = super().ttm(tags, end, unit)
        if v is not None or len(tags) < 2:
            return v
        by = {}
        for t in tags:
            for i in self.items(t, unit):
                by.setdefault(i[:2], i)
        self.merged = list(by.values())
        self.memo.pop((None, unit), None)
        return super().ttm([None], end, unit)


_revenue = U.revenue
U.revenue = lambda f, end: _revenue(f, end) or f.ttm(U.REV, end)

_shares = U.shares


def shares(f, end):
    """Diluted shares; else basic shares; else profit divided by earnings per share (Alphabet before 2024)."""
    for tag in ("WeightedAverageNumberOfDilutedSharesOutstanding", "WeightedAverageNumberOfShareOutstandingBasicAndDiluted",
                "WeightedAverageNumberOfSharesOutstandingBasic"):
        v = _shares(f, end, tag)
        if v[0]:
            return v
    eps = [i for i in f.items("EarningsPerShareDiluted", "USD/shares") if i[0]]
    ni = {i[:2]: i[2] for t in reversed(U.NI) for i in f.items(t)}

    def implied(day):
        at = [i for i in eps if U.near(i[1], day) and abs(i[2]) >= 0.2 and ni.get(i[:2], 0) * i[2] > 0]
        i = max(at, key=lambda i: (i[1] - i[0]).days, default=None)
        return ni[i[:2]] / i[2] if i else None
    now = implied(end)
    return (now, implied(end - timedelta(365)), None) if now else (None, None, None)


U.shares = shares


def fails(f):
    """True when the report shows a loss or no free cash flow. False when figures are only missing."""
    end = max((e for t in U.OCF for s, e, _, _ in f.items(t) if s), default=None)
    if end is None:
        return False
    ni, ocf, capex = (f.ttm(t, end) for t in (U.NI, U.OCF, U.CAPEX))
    return (ni is not None and ni <= 0) or (ocf is not None and ocf <= (capex or 0))


def download(cik, cache):
    p = os.path.join(cache, f"{cik}.json.gz") if cache else None
    if p and os.path.exists(p):
        with gzip.open(p, "rt") as fh:
            return json.load(fh)
    s = U.get(f"/submissions/CIK{cik:010d}.json")
    if not s:
        return None
    r = s["filings"]["recent"]
    o = {k: s.get(k) for k in ("name", "tickers", "exchanges", "sic")}
    o["docs"] = [(d, f, n) for d, f, n in zip(r["filingDate"], r["form"], r["primaryDocument"]) if f in REPORTS]
    if U.sector(o["sic"]):
        facts = (U.get(f"/api/xbrl/companyfacts/CIK{cik:010d}.json") or {}).get("facts", {})
        o["g"] = {t: v for t, v in facts.get("us-gaap", {}).items() if t in TAGS}
        o["float"] = facts.get("dei", {}).get("EntityPublicFloat")
    if p:
        with gzip.open(p, "wt", compresslevel=3) as fh:
            json.dump(o, fh)
    return o


def old_ticker(docs):
    """Ticker from the report file names. At least two names must agree, or one in the plain iXBRL form."""
    names = Counter()
    for _, form, doc in sorted((d for d in docs if d[1] in REPORTS), reverse=True)[:6]:
        m = re.match(r"([a-z]{1,5})-20\d{6}(?:[x_]?10[kq]\w*)?\.htm", doc.lower())
        if m:
            names[m[1]] += 2
            continue
        m = re.match(r"([a-z]{1,5})[-_]?(?:\d{6,8}|20\d\d|10[kq]|10-[kq]|q[1-4])", doc.lower())
        if m and m[1] not in ("d", "a", "form", "v", "tm", "f", "q", "k", "fy", "ex", "body", "main", "s", "t", "g", "e", "b", "p"):
            names[m[1]] += 1
    if not names:
        return None
    t, n = names.most_common(1)[0]
    return t.upper() if n >= 2 else None


def floats(o):
    rows = ((o.get("float") or {}).get("units") or {}).get("USD", [])
    by = {x["end"]: x["val"] for x in sorted(rows, key=lambda x: x["filed"]) if x["val"] > 0}
    return sorted(by.items())


def build(job):
    """(status, row) of one company; the status is counted in the file so the page can show what is missing."""
    cik, cache, today = job
    try:
        o = download(cik, cache)
        if not o or not o.get("g"):
            return "no data or excluded sector", None
        fl = floats(o)
        if not fl or max(v for _, v in fl) < MIN_FLOAT:
            return "too small or no public float", None
        seen = {x["filed"]: 1 for v in o["g"].values() for rows in v["units"].values() for x in rows
                if x["form"].split("/")[0] in REPORTS and x["filed"] >= FIRST}
        rows, good = [], 0
        for day in sorted(seen):
            known = Known(o["g"], day)
            f = U.figures(known, date.fromisoformat(day), loose=True)
            if f:
                f["filed"] = day
                rows.append([f[k] for k in FIELDS])
                good += 1
            elif rows and len(rows[-1]) > 1 and fails(known):
                rows.append([day])        # from here on the company fails; with missing data the last report stands
        if not good:
            return "never profitable with positive cash flow", None
        ex = o.get("exchanges") or []
        tk = [t for t, e in zip(o.get("tickers") or [], ex) if e in ("Nasdaq", "NYSE", "CboeBZX", "NYSE American")]
        out = {"t": None, "n": o["name"], "sec": U.sector(o["sic"]), "s": rows}
        if tk:
            out["t"] = tk[0].replace("-", ".")
            return "listed", out
        last = max(seen)
        out["last"] = last
        out["fl"] = [[d, round(v / 1e6)] for d, v in fl if d >= "2015"]
        out["t"] = old_ticker(o["docs"])
        if not out["t"]:
            return "gone, ticker unknown", None
        return "gone", out
    except (RuntimeError, KeyError, ValueError, TypeError, ZeroDivisionError, IndexError) as e:
        return f"error {type(e).__name__}", None


def candidates():
    ciks = set()
    for y in range(2014, date.today().year + 1):
        for tag in U.OCF:
            fr = U.get(f"/api/xbrl/frames/us-gaap/{tag}/USD/CY{y}.json")
            ciks |= {x["cik"] for x in (fr or {}).get("data", []) if x["val"] >= U.MIN_OCF}
    return sorted(ciks)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cik", type=int, nargs="*")
    ap.add_argument("--cache")
    ap.add_argument("--out", default="data/history.json")
    a = ap.parse_args()
    if a.cache:
        os.makedirs(a.cache, exist_ok=True)
    today = date.today().isoformat()
    ciks = a.cik or candidates()
    print(len(ciks), "companies to read", file=sys.stderr)
    tmp = a.cache
    if not tmp:
        import tempfile
        tmp = tempfile.mkdtemp()
    failed = []

    def fetch(cik):
        try:
            download(cik, tmp)
        except (RuntimeError, KeyError, ValueError, TypeError) as e:
            failed.append(f"{cik}: {e!r}")

    # downloads share one rate limit, so they stay in this process; the arithmetic uses every core
    with ThreadPoolExecutor(8) as ex:
        list(ex.map(fetch, ciks))
    for f in failed[:20]:
        print("not downloaded", f, file=sys.stderr)
    if len(failed) > len(ciks) * 0.02:
        raise SystemExit("Too many failed downloads: keeping the old file.")
    bad = {int(f.split(":")[0]) for f in failed}
    count, out = Counter(), []
    with ProcessPoolExecutor() as ex:
        for status, row in ex.map(build, [(c, tmp, today) for c in ciks if c not in bad], chunksize=20):
            count[status] += 1
            if row:
                out.append(row)
    out.sort(key=lambda x: (x["t"], "last" in x))
    print(dict(count), file=sys.stderr)
    errors = sum(n for k, n in count.items() if k.startswith("error"))
    if not a.cik and (len(out) < 1000 or errors > len(ciks) * 0.02):
        raise SystemExit("Too few stocks or too many errors: keeping the old file.")
    head = {"asof": today, "source": "SEC EDGAR XBRL (data.sec.gov)", "fields": FIELDS, "count": dict(count)}
    with open(a.out, "w") as fh:
        fh.write(json.dumps(head, separators=(",", ":"))[:-1] + ',"stocks":[\n')
        fh.write(",\n".join(json.dumps(x, separators=(",", ":")) for x in out))
        fh.write("\n]}\n")


if __name__ == "__main__":
    main()
