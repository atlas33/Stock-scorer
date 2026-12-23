#!/usr/bin/env python3
"""Build data/watchlist.json: company figures and the next earnings date for the stocks built into the page.

Uses the same free SEC EDGAR figures as build_universe.py. Needs no key.
SEC has no analyst estimates and no calendar of future reports. The next earnings date is therefore an
estimate: the date of the same report one year before plus 364 days, which keeps the weekday. Over 266 past
reports of these stocks this was within 1 day in 70% of the cases and within 8 days in 98%.

Usage: python3 scripts/build_watchlist.py [--only TICKER ...] [--out FILE]
"""
import argparse
import json
import re
import sys
from datetime import date, timedelta
from pathlib import Path

from build_universe import D, company, get

ROOT = Path(__file__).resolve().parent.parent

# SEC company numbers. Add a line here when a stock is added to the page.
CIK = {
    "AGX": 100591, "AMAT": 6951, "ANET": 1596532, "APP": 1751008, "BKNG": 1075531, "COP": 1163165, "DECK": 910521,
    "EME": 105634, "EOG": 821189, "FIX": 1035983, "GMED": 1237831, "GOOGL": 1652044, "HALO": 1159036, "IESC": 1048268,
    "INTU": 896878, "KLAC": 319201, "LRCX": 707549, "META": 1326801, "MNST": 865752, "MU": 723125, "NEM": 1164727,
    "NFLX": 1065280, "NVDA": 1045810, "PODD": 1145197, "STRL": 874238, "STX": 1137789, "TSM": 1046179, "UBER": 1543151,
    "VRTX": 875320, "VST": 1692819, "WDC": 106040,
}

# Dates the company itself has announced. A past date is ignored, so old lines do no harm.
CONFIRMED = {
    "NFLX": "2027-01-21",  # company press release, 14 Dec 2026
}

# Files no 10-Q or 8-K with the SEC. Has reported on the third Thursday of these months.
THIRD_THURSDAY = {"TSM": (1, 4, 7, 10)}


def third_thursday(y, m):
    first = date(y, m, 1)
    return first + timedelta((3 - first.weekday()) % 7 + 14)


def report_dates(sub):
    """Past earnings dates, oldest first: the last results 8-K (item 2.02) before each 10-Q or 10-K."""
    r = sub["filings"]["recent"]
    rows = list(zip(r["form"], r["filingDate"], r["reportDate"], r["items"]))
    results = sorted(D(f) for form, f, _, items in rows if form == "8-K" and "2.02" in items)
    out, filed = set(), []
    for form, f, end, _ in rows:
        if form in ("10-Q", "10-K") and end:
            before = [d for d in results if D(end) < d <= D(f)]
            out.add(before[-1] if before else D(f))
            filed.append(D(f))
    out = sorted(out)
    # results are out but the 10-Q is not filed yet
    if len(out) >= 4:
        due = out[-4] + timedelta(364)
        fresh = [d for d in results if d > max(filed) and abs((d - due).days) <= 21]
        if fresh:
            out.append(fresh[-1])
    return out


def earnings(t, sub, today):
    if t in THIRD_THURSDAY:
        days = [third_thursday(y, m) for y in (today.year - 1, today.year, today.year + 1) for m in THIRD_THURSDAY[t]]
        last, nxt = max(d for d in days if d < today), min(d for d in days if d >= today)
    else:
        past = report_dates(sub)
        if len(past) < 4:
            return None
        last, nxt = past[-1], past[-4] + timedelta(364)
    e = {"d": nxt.isoformat(), "est": True, "last": last.isoformat()}
    c = CONFIRMED.get(t)
    if c and D(c) >= today and D(c) > last:
        e.update(d=c, est=False)
    return e


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*")
    ap.add_argument("--out", default=str(ROOT / "data/watchlist.json"))
    a = ap.parse_args()
    page = (ROOT / "index.html").read_text(encoding="utf-8")
    data = json.loads(re.search(r'<script id="data"[^>]*>(.*?)</script>', page, re.S).group(1))
    todo = [s["t"] for s in data["stocks"] if not a.only or s["t"] in a.only]
    today, out, bad = date.today(), [], []
    for t in todo:
        if t not in CIK:
            bad.append(f"{t}: no SEC company number in this script")
            continue
        try:
            sub = get(f"/submissions/CIK{CIK[t]:010d}.json")
            if t not in [x.replace("-", ".") for x in sub["tickers"]]:
                raise ValueError(f"ticker not listed under CIK {CIK[t]}")
            row = company(CIK[t], {"t": t, "n": sub["name"], "sec": ""}, watch=True) or {"t": t}
            row.pop("sec", None)
            row["earn"] = earnings(t, sub, today)
            out.append(row)
            if "end" not in row:
                print(t, "has no usable quarterly figures at the SEC", file=sys.stderr)
        except (RuntimeError, KeyError, ValueError, TypeError, ZeroDivisionError) as e:
            bad.append(f"{t}: {e!r}")
    for b in bad:
        print("skipped", b, file=sys.stderr)
    print(len(out), "stocks written,", len(bad), "skipped", file=sys.stderr)
    if len(bad) > len(todo) * 0.1:
        raise SystemExit("Too many errors: keeping the old file.")
    with open(a.out, "w") as fh:
        fh.write('{"asof":"%s","source":"SEC EDGAR XBRL (data.sec.gov)","stocks":[\n' % today.isoformat())
        fh.write(",\n".join(json.dumps(x, separators=(",", ":")) for x in out))
        fh.write("\n]}\n")


if __name__ == "__main__":
    main()
