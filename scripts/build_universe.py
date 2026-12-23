#!/usr/bin/env python3
"""Build data/universe.json for the Scout section from the free SEC EDGAR APIs.

Needs no key and no third-party package. Prices are not included: the page adds
them in the browser. Analyst estimates are not in SEC data, so the forward
criteria stay empty.

Usage: python3 scripts/build_universe.py [--limit N] [--out FILE]
"""
import argparse
import gzip
import json
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta

BASE = "https://data.sec.gov"
UA = "stock-scorer/1.0 (automated research client)"
MIN_OCF = 40e6        # a $2B company at P/FCF 45 or lower earns at least this much cash
MAX_AGE = 200         # days since the last reported quarter ended
RATE = 8              # requests per second; SEC allows 10

_lock = threading.Lock()
_next = [0.0]


def get(path, tries=4):
    for n in range(tries):
        with _lock:
            now = time.monotonic()
            wait = max(0.0, _next[0] - now)
            _next[0] = max(now, _next[0]) + 1 / RATE
        time.sleep(wait)
        req = urllib.request.Request(BASE + path, headers={"User-Agent": UA, "Accept-Encoding": "gzip"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                raw = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                return json.loads(raw)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code == 403:
                raise SystemExit("SEC refused the request (HTTP 403). Stopping.")
            err = e
        except OSError as e:
            err = e
        time.sleep(2 ** n)
    raise RuntimeError(f"{path}: {err}")


def D(s):
    return date.fromisoformat(s)


def near(a, b, days=12):
    return abs((a - b).days) <= days


class Facts:
    def __init__(self, facts):
        self.g = facts.get("us-gaap", {})

    def items(self, tag, unit="USD"):
        """Newest filed value for each period of one tag."""
        best = {}
        for x in self.g.get(tag, {}).get("units", {}).get(unit, []):
            k = (x.get("start"), x["end"])
            # Full-year numbers come from annual reports first: some 10-Qs label a quarter as a year by mistake
            x["_o"] = (x["form"].startswith("10-K"), x["filed"])
            if k not in best or x["_o"] >= best[k]["_o"]:
                best[k] = x
        return [(D(s) if s else None, D(e), v["val"], v["filed"]) for (s, e), v in best.items()]

    def ttm(self, tags, end, unit="USD"):
        """Sum over the 12 months that end at `end`: the year itself, or year + YTD - prior YTD."""
        for tag in tags:
            it = [i for i in self.items(tag, unit) if i[0]]
            at = [i for i in it if near(i[1], end)]
            if not at:
                continue
            s, e, v, _ = max(at, key=lambda i: (i[1] - i[0]).days)
            n = (e - s).days
            if 340 <= n <= 385:
                return v
            fy = [i for i in it if near(i[1], s) and 340 <= (i[1] - i[0]).days <= 385]
            py = [i for i in it if near(i[1], e - timedelta(365)) and abs((i[1] - i[0]).days - n) <= 12]
            if fy and py:
                return fy[0][2] + v - py[0][2]
        return None

    def at(self, tags, end, unit="USD"):
        for tag in tags:
            it = [i for i in self.items(tag, unit) if i[0] is None and near(i[1], end)]
            if it:
                return max(it, key=lambda i: i[3])[2]
        return None

    def total(self, tags, end):
        v = [x for x in (self.at([t], end) for t in tags) if x is not None]
        return sum(v) if v else None


REV = ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues",
       "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueNet"]
OCF = ["NetCashProvidedByUsedInOperatingActivities",
       "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"]
CAPEX = ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets",
         "PaymentsToAcquireOilAndGasPropertyAndEquipment", "PaymentsForProceedsFromProductiveAssets",
         "PaymentsForCapitalImprovements", "PaymentsToAcquireMachineryAndEquipment",
         "PaymentsToAcquireOtherPropertyPlantAndEquipment"]
NI = ["NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"]
DA = ["DepreciationDepletionAndAmortization", "DepreciationAndAmortization",
      "DepreciationAmortizationAndAccretionNet", "DepreciationAmortizationAndOther", "Depreciation"]
INT = ["InterestExpense", "InterestExpenseNonoperating", "InterestExpenseDebt", "InterestPaidNet"]
PRETAX = ["IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",
          "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments"]
COGS = ["CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold"]
EQ = ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"]
CASH = ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"]
STI = ["ShortTermInvestments", "MarketableSecuritiesCurrent", "AvailableForSaleSecuritiesDebtSecuritiesCurrent"]


def revenue(f, end):
    v = [x for x in (f.ttm([t], end) for t in REV) if x]
    return max(v) if v else None


def debt(f, end):
    lt = f.at(["LongTermDebtNoncurrent", "LongTermDebtAndCapitalLeaseObligations"], end)
    if lt is not None:
        cur = f.at(["DebtCurrent"], end)
        if cur is None:
            cur = f.total(["LongTermDebtCurrent", "ShortTermBorrowings", "CommercialPaper"], end)
        return lt + (cur or 0)
    return f.at(["LongTermDebt", "DebtInstrumentCarryingAmount", "ConvertibleNotesPayable"], end)


def shares(f, end, tag="WeightedAverageNumberOfDilutedSharesOutstanding"):
    """Diluted average shares of the newest quarter, and one year before from the same filing."""
    rows = [x for x in f.g.get(tag, {}).get("units", {}).get("shares", [])
            if x.get("start")]
    now = [x for x in rows if near(D(x["end"]), end)]
    if not now:
        return None, None, None
    n = min(now, key=lambda x: (-D(x["filed"]).toordinal(), (D(x["end"]) - D(x["start"])).days))
    ln = (D(n["end"]) - D(n["start"])).days
    p = [x for x in rows if x["accn"] == n["accn"] and near(D(x["end"]), D(n["end"]) - timedelta(365))
         and abs((D(x["end"]) - D(x["start"])).days - ln) <= 12]
    return n["val"], (p[0]["val"] if p else None), n["filed"]


def ratio(a, b):
    return a / b if a is not None and b else None


def snapshot(f, end):
    m = {k: f.ttm(t, end) for k, t in dict(ni=NI, ocf=OCF, capex=CAPEX, op=["OperatingIncomeLoss"], cogs=COGS,
                                           gp=["GrossProfit"], tax=["IncomeTaxExpenseBenefit"], pre=PRETAX).items()}
    m["rev"] = revenue(f, end)
    # no operating income line in the report: profit before tax plus interest is close to it
    if m["op"] is None and m["pre"] is not None:
        m["op"] = m["pre"] + (f.ttm(INT, end) or 0)
    for k, t in dict(ta=["Assets"], ca=["AssetsCurrent"], cl=["LiabilitiesCurrent"], eq=EQ).items():
        m[k] = f.at(t, end)
    m["ltd"] = f.at(["LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations"], end)
    if m["gp"] is None and m["rev"] and m["cogs"] is not None:
        m["gp"] = m["rev"] - m["cogs"]
    return m


def piotroski(a, b, sh, sh0):
    """All nine tests, or None when more than one cannot be computed."""
    def gt(x, y):
        return None if x is None or y is None else x > y
    t = [gt(a["ni"], 0), gt(a["ocf"], 0), gt(ratio(a["ni"], a["ta"]), ratio(b["ni"], b["ta"])), gt(a["ocf"], a["ni"]),
         True if not a["ltd"] else (None if b["ta"] is None else not gt(ratio(a["ltd"], a["ta"]), ratio(b["ltd"] or 0, b["ta"]))),
         gt(ratio(a["ca"], a["cl"]), ratio(b["ca"], b["cl"])),
         None if not sh or not sh0 else sh <= sh0,
         gt(ratio(a["gp"], a["rev"]), ratio(b["gp"], b["rev"])),
         gt(ratio(a["rev"], a["ta"]), ratio(b["rev"], b["ta"]))]
    if t.count(None) > 1:
        return None
    return sum(1 for x in t if x)


def cagr(f):
    """Fiscal-year revenue growth per year over 4 years, or 3 when 4 are not available."""
    by = {}
    for tag in REV:
        for s, e, v, _ in f.items(tag):
            if s and 340 <= (e - s).days <= 385 and v > 0:
                by[e] = max(v, by.get(e, 0))
    if not by:
        return None
    last = max(by)
    for y in (4, 3):
        o = [v for e, v in by.items() if near(e, last - timedelta(round(365.25 * y)))]
        if o:
            return ((by[last] / max(o)) ** (1 / y) - 1) * 100
    return None


def company(cik, sub, watch=False):
    """Figures of one company. With watch=True a loss or a missing capex line does not drop the company."""
    j = get(f"/api/xbrl/companyfacts/CIK{cik:010d}.json")
    if not j or "us-gaap" not in j.get("facts", {}):
        return None
    f = Facts(j["facts"])
    out = figures(f, date.today(), watch=watch)
    return out and {"t": sub["t"], "n": sub["n"], "sec": sub["sec"], **out}


def figures(f, today, loose=False, watch=False):
    """The numbers of one company from the facts in f, or None when it is unprofitable, stale or incomplete.

    loose scales the year-to-date capex to a full year when no annual figure exists.
    """
    ends = [e for t in OCF for s, e, _, _ in f.items(t) if s]
    if not ends:
        return None
    end = max(ends)
    if (today - end).days > MAX_AGE:
        return None
    a = snapshot(f, end)
    b = snapshot(f, end - timedelta(365))
    sh, sh0, filed = shares(f, end)
    if None in (a["rev"], a["ni"], a["ocf"], a["ta"], sh) or a["rev"] <= 0 or (a["ni"] <= 0 and not watch):
        return None
    # some companies stop tagging a small capex line in quarterly reports: use the last annual figure
    capex_old = a["capex"] is None
    if capex_old:
        yr = [i for t in CAPEX for i in f.items(t) if i[0] and (i[1] - i[0]).days >= 340 and (end - i[1]).days < 740]
        ytd = [i for t in CAPEX for i in f.items(t) if i[0] and 80 <= (i[1] - i[0]).days < 340 and (end - i[1]).days < 130] if loose else []
        if yr:
            a["capex"] = max(yr, key=lambda i: i[1])[2]
        elif ytd:
            y = max(ytd, key=lambda i: (i[1], i[1] - i[0]))
            a["capex"] = y[2] * 365 / (y[1] - y[0]).days
        elif not watch:
            return None
    fcf = None if a["capex"] is None else a["ocf"] - a["capex"]
    if not watch and fcf <= 0:
        return None
    dbt, cash = debt(f, end), f.at(CASH, end)
    cash = None if cash is None else cash + (f.at(STI, end) or 0)
    da = f.ttm(DA, end)
    ebitda = a["op"] + da if a["op"] is not None and da is not None else None
    intr = f.ttm(INT, end)
    liab = f.at(["Liabilities"], end)
    if liab is None and a["eq"] is not None:
        liab = a["ta"] - a["eq"]
    re_ = f.at(["RetainedEarningsAccumulatedDeficit"], end)
    taxr = min(0.35, max(0, a["tax"] / a["pre"])) if a["tax"] is not None and a["pre"] and a["pre"] > 0 else 0.21
    ic = (dbt or 0) + a["eq"] if a["eq"] is not None else None
    roic = a["op"] * (1 - taxr) / ic * 100 if a["op"] is not None and ic and ic > 0 else None
    # Altman Z without the market value part, which needs today's price
    z0 = None
    if None not in (a["ca"], a["cl"], re_, a["op"]) and liab:
        z0 = (1.2 * (a["ca"] - a["cl"]) + 1.4 * re_ + 3.3 * a["op"] + a["rev"]) / a["ta"]

    def r(x, n=2):
        return None if x is None else round(x, n)
    M = 1e6
    out = {"end": end.isoformat(), "filed": filed,
            "sh": r(sh / M, 3), "ni": r(a["ni"] / M), "fcf": r(fcf / M) if fcf is not None else None, "ebitda": r(ebitda / M) if ebitda else None,
            "debt": r(dbt / M) if dbt is not None else None, "cash": r(cash / M) if cash is not None else None,
            "tl": r(liab / M) if liab else None, "z0": r(z0, 3), "roic": r(roic, 1), "cagr": r(cagr(f), 1),
            "pio": piotroski(a, b, sh, sh0), "opm": r(ratio(a["op"], a["rev"]) * 100, 1) if a["op"] is not None else None,
            "dil": r((sh / sh0 - 1) * 100) if sh0 else None,
            "ic": r(ebitda / intr, 1) if ebitda and intr and intr > 0 else None}
    if capex_old and fcf is not None:
        out["cx"] = 1
    return out


def sector(sic):
    """Broad sector from the SEC industry code (rough: SIC is an old scheme)."""
    n = int(sic or 0)
    if 6000 <= n <= 6799:
        return None
    def any_(*r):
        return any(a <= n <= b for a, b in r)
    if any_((2833, 2836), (3840, 3851), (5047, 5047), (5122, 5122), (5912, 5912), (6324, 6324), (8000, 8099), (8731, 8731)):
        return "Healthcare"
    if any_((3570, 3579), (3660, 3679), (3812, 3812), (3820, 3829), (3559, 3559), (7370, 7379), (5045, 5045), (5065, 5065)):
        return "Technology"
    if any_((1200, 1389), (2900, 2999), (4600, 4619), (4922, 4923), (5171, 5172), (6792, 6792)):
        return "Energy"
    if any_((1000, 1199), (1400, 1499), (2400, 2439), (2600, 2699), (2800, 2829), (2850, 2899), (3200, 3399)):
        return "Materials"
    if any_((2000, 2199), (2840, 2844), (5140, 5159), (5180, 5182), (5400, 5499), (100, 299), (5331, 5331)):
        return "Consumer staples"
    if any_((4800, 4899), (2710, 2741), (7310, 7319), (7810, 7841), (7819, 7822)):
        return "Communication"
    if any_((4900, 4991),):
        return "Utilities"
    if any_((4700, 4729), (2200, 2399), (2500, 2599), (3000, 3199), (3630, 3659), (3711, 3716), (3750, 3751), (3900, 3999), (5000, 5030),
            (5200, 5990), (7000, 7099), (7200, 7299), (7500, 7599), (7900, 7999), (8200, 8299), (1520, 1531)):
        return "Consumer cyclical"
    return "Industrials"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int)
    ap.add_argument("--cik", type=int, nargs="*")
    ap.add_argument("--out", default="data/universe.json")
    a = ap.parse_args()
    ciks = set(a.cik or [])
    if not ciks:
        y = date.today().year
        for yr in (y - 1, y):
            for tag in OCF:
                fr = get(f"/api/xbrl/frames/us-gaap/{tag}/USD/CY{yr}.json")
                ciks |= {x["cik"] for x in (fr or {}).get("data", []) if x["val"] >= MIN_OCF}
    ciks = sorted(ciks)[: a.limit]
    print(len(ciks), "companies with enough operating cash flow", file=sys.stderr)
    bad = []

    def one(cik):
        try:
            s = get(f"/submissions/CIK{cik:010d}.json")
            if not s or not s.get("tickers"):
                return None
            ex = s.get("exchanges") or []
            tk = [t for t, e in zip(s["tickers"], ex) if e in ("Nasdaq", "NYSE", "CboeBZX", "NYSE American")]
            sec = sector(s.get("sic"))
            if not tk or not sec:
                return None
            # Alpaca writes share classes with a dot (BF.B), SEC with a dash
            return company(cik, {"t": tk[0].replace("-", "."), "n": s["name"], "sec": sec})
        except (RuntimeError, KeyError, ValueError, TypeError, ZeroDivisionError) as e:
            bad.append(f"{cik}: {e!r}")
            return None

    with ThreadPoolExecutor(8) as ex:
        out = [x for x in ex.map(one, ciks) if x]
    out.sort(key=lambda x: x["t"])
    for b in bad[:20]:
        print("skipped", b, file=sys.stderr)
    print(len(out), "stocks written,", len(bad), "skipped on errors", file=sys.stderr)
    if not a.cik and not a.limit and (len(out) < 500 or len(bad) > len(ciks) * 0.05):
        raise SystemExit("Too few stocks or too many errors: keeping the old file.")
    doc = {"asof": date.today().isoformat(), "source": "SEC EDGAR XBRL (data.sec.gov)", "stocks": out}
    with open(a.out, "w") as fh:
        fh.write('{"asof":"%s","source":"%s","stocks":[\n' % (doc["asof"], doc["source"]))
        fh.write(",\n".join(json.dumps(x, separators=(",", ":")) for x in out))
        fh.write("\n]}\n")


if __name__ == "__main__":
    main()
