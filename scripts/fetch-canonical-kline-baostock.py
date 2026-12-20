#!/usr/bin/env python3
"""Fetch full-history, unadjusted BaoStock OHLCV rows into a new labelled cache.

Usage:
  python3 scripts/fetch-canonical-kline-baostock.py <universe.json> <output-dir> [end-date]

The source cache is intentionally separate from data/backtest/kline. It stores
raw prices, share volume, yuan turnover and BaoStock's exchange ex-right
reference close; canonical-kline.mjs later creates the adjusted series.
"""

import json
import os
import pathlib
import socket
import sys
import time
from datetime import datetime, timezone

import baostock as bs

FIELDS = "date,code,open,high,low,close,preclose,volume,amount,tradestatus,pctChg,isST"
START_DATE = "1990-01-01"


def atomic_json(path: pathlib.Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + f".{os.getpid()}.tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    temp.replace(path)


def number(value: str, *, allow_zero: bool = False) -> float | None:
    if value == "":
        return None
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    if result != result or result in (float("inf"), float("-inf")) or (allow_zero and result < 0) or (not allow_zero and result <= 0):
        return None
    return result


def fetch_one(code: str, end_date: str) -> dict:
    bs_code = f"{code[:2]}.{code[2:]}"
    last_error = ""
    for attempt in range(3):
        try:
            result = bs.query_history_k_data_plus(
                bs_code,
                FIELDS,
                start_date=START_DATE,
                end_date=end_date,
                frequency="d",
                adjustflag="3",
            )
            if result.error_code != "0":
                raise RuntimeError(f"{result.error_code}: {result.error_msg}")
            rows = []
            while result.next():
                raw = dict(zip(result.fields, result.get_row_data()))
                if not raw.get("date"):
                    continue
                prices = {key: number(raw.get(field, "")) for key, field in (
                    ("open", "open"), ("high", "high"), ("low", "low"), ("close", "close"))}
                volume = number(raw.get("volume", ""), allow_zero=True)
                amount = number(raw.get("amount", ""), allow_zero=True)
                # Missing prices/turnover remain missing; skip that bar instead of inventing 0.
                if any(value is None for value in prices.values()) or volume is None or amount is None:
                    continue
                rows.append({
                    "date": raw["date"],
                    **prices,
                    "prevClose": number(raw.get("preclose", "")),
                    "volume": volume,
                    "amount": amount,
                    "tradestatus": raw.get("tradestatus") or None,
                    "pctChg": number(raw.get("pctChg", "")),
                    "isST": raw.get("isST") or None,
                })
            if result.error_code != "0":
                raise RuntimeError(f"pagination {result.error_code}: {result.error_msg}")
            if not rows:
                raise RuntimeError("empty history response")
            return {
                "metadata": {
                    "schemaVersion": 1,
                    "source": "baostock",
                    "priceBasis": "unadjusted",
                    "adjustflag": "3",
                    "volumeUnit": "shares",
                    "amountUnit": "CNY",
                    "startDate": rows[0]["date"],
                    "endDate": rows[-1]["date"],
                    "fetchedAt": datetime.now(timezone.utc).isoformat(),
                    "rowCount": len(rows),
                },
                "code": code,
                "fields": FIELDS.split(","),
                "rows": rows,
            }
        except Exception as exc:
            last_error = str(exc)
            if attempt < 2:
                time.sleep(1 + attempt * 2)
    raise RuntimeError(last_error)


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__.strip())
        return 2
    universe_path = pathlib.Path(sys.argv[1])
    out_dir = pathlib.Path(sys.argv[2])
    end_date = sys.argv[3] if len(sys.argv) > 3 else "2026-12-18"
    universe = json.loads(universe_path.read_text(encoding="utf-8"))
    codes = universe.get("ids") if isinstance(universe, dict) else universe
    if not isinstance(codes, list) or not codes:
        raise RuntimeError("Universe must be a JSON array or an object with an ids array")
    if any(not isinstance(code, str) or len(code) != 8 or code[:2] not in ("sh", "sz", "bj") for code in codes):
        raise RuntimeError("Universe contains an invalid prefixed security id")
    # Index series are needed as the common calendar and risk benchmark in
    # strict offline backtests; include the exact CSI 300 index explicitly.
    codes = [*codes, "sh000300"]
    codes = list(dict.fromkeys(codes))
    out_dir.mkdir(parents=True, exist_ok=True)
    errors = []
    fetched = skipped = 0
    socket.setdefaulttimeout(20)
    login = bs.login()
    if login.error_code != "0":
        raise RuntimeError(f"BaoStock login failed: {login.error_code}: {login.error_msg}")
    try:
        for i, code in enumerate(codes, 1):
            path = out_dir / f"{code}.json"
            if path.exists():
                try:
                    existing = json.loads(path.read_text(encoding="utf-8"))
                    meta = existing.get("metadata", {})
                    if meta.get("source") == "baostock" and meta.get("priceBasis") == "unadjusted" and meta.get("endDate", "") >= end_date:
                        skipped += 1
                        continue
                except Exception:
                    pass
            try:
                atomic_json(path, fetch_one(code, end_date))
                fetched += 1
            except Exception as exc:
                errors.append({"id": code, "error": str(exc)})
            if i % 25 == 0 or i == len(codes):
                print(f"{i}/{len(codes)} fetched={fetched} resumed={skipped} errors={len(errors)}", flush=True)
            time.sleep(0.15)
    finally:
        bs.logout()
    summary = {
        "source": "baostock",
        "adjustflag": "3",
        "startDate": START_DATE,
        "endDate": end_date,
        "universeCount": len(codes),
        "fetched": fetched,
        "resumed": skipped,
        "errors": errors,
        "finishedAt": datetime.now(timezone.utc).isoformat(),
    }
    atomic_json(out_dir / "fetch-summary.json", summary)
    print(f"DONE {fetched} fetched, {skipped} resumed, {len(errors)} errors → {out_dir}", flush=True)
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
