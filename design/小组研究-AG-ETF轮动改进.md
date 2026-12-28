# 小组研究 · AG：行业/宽基 ETF 截面轮动与择时改进

- **研究人**：Antigravity（AG）
- **数据源**：`/Volumes/colorful/chiheng/data/group-work/etf-long-3y.json`（2023-01-03 至 2026-12-28，共 966 个交易日；原始键 20 只，其中 `sh515790`、`sz159869`、`sh510050` 为空数组，**有效标的 17 只**：沪深300 `sh510300`、中证500 `sh510500`、创业板 `sz159915`、科创50 `sh588000`、中证1000 `sh512100`、证券 `sh512880`、银行 `sh512800`、新能源车 `sh515030`、医疗 `sh512170`、医药 `sh512010`、酒 `sh512690`、消费 `sz159928`、芯片 `sz159995`、煤炭 `sh515220`、军工 `sh512660`、黄金 `sh518880`、纳指 `sh513100`）
- **回测窗口**：`MA200` 预热后共约 **765–766 个交易日**（2023-10 下旬至 2026-12-28，约 3.04 年；现金收益按 0% 保守计）
- **成本与成交口径**：
  - 主校验口径：**次日开盘成交（`o2o`）**——`t` 日收盘计算全部信号，`t+1` 日开盘调仓成交（持有 `o[t+2]/o[t+1]-1`），彻底杜绝同日收盘成交的时点乐观偏差；
  - 参照口径：**同日尾盘成交（`c2c`）**——用于与 lead 基线逐日收盘口径对齐比较；
  - **费用**：单边 **0.05%**（含佣金与冲击成本，双边往返 **0.10%**，ETF 无印花税），按每日实际单边换手率 `turnover × 2 × 0.0005` 扣减。

---

## 一、核心结论（一句话）

在「25 日动量 Top3 + MA200 过滤」逐日模型基础上，引入 **「风险调整动量排名（Mom/Vol）+ 波动率倒数加权（InvVol）+ 持有缓冲（Top5 留仓）+ 组合波动率目标控制（14% 上限不加杠杆）」** 后，在严格的**次日开盘成交（o2o）+ 双边 0.10% 扣费**口径下：
- **t 值**：由基线 `1.45`（`c2c` `1.60`）提升至 **`2.47`**（Sharpe `1.42`）；
- **年化收益（CAGR）**：**`21.8%`**（近 3 年总收益 **`+82.1%`**，2023–2026 四年全正：`+1.2% / +25.0% / +28.9% / +11.7%`）；
- **最大回撤（MDD）**：由基线 `-26.7%` 压降至 **`-12.4%`**（满足 `< 18%` 硬约束），日均单边换手率从 `12.6%` 腰斩至 **`6.3%`**，前后半段 Sharpe 完全一致（`H1=1.42 / H2=1.43`），且在纯 A 股 15 只 ETF（剔除黄金与纳指）下依然保持 **`t=2.13`、MDD `-10.6%`**。

---

## 二、推荐改进规则（可直接落地实盘/纸面）

每个交易日 `t` 收盘后计算（严格仅用截至 `t` 日收盘数据），于 `t+1` 日开盘（或 `t` 日 14:55 尾盘）执行：

1. **趋势资格过滤**：仅保留 `close[t] > MA200[t]` 的 ETF。
2. **风险调整动量打分**：对每只 ETF 计算 25 日收益率 `mom25 = close[t]/close[t-25] - 1` 与 20 日年化波动率 `vol20 = std(r[t-19..t]) * sqrt(252)`，按 `score = mom25 / vol20` 降序排名。
3. **持有缓冲（降换手）**：目标持仓数 `top_k = 3`，缓冲阈值 `keep_k = 5`。
   - 原持仓标的只要仍在合格池且排名 `<= 5`，优先保留；
   - 空余名额按 `score` 从高到低补足至最多 3 只；若合格池不足 3 只，按 `len(held)/3` 比例配置，其余留现金。
4. **风险平价加权（InvVol）**：入选标的不等权，按 `1 / vol20` 分配权重，使高波品种（芯片/科创50/证券）与低波品种（黄金/银行/宽基）风险贡献均衡。
5. **组合波动率目标控制（VolTarget = 14%）**：按当前权重计算该篮子近 20 日已实现年化波动率 `port_vol20`，总仓位上限 `exposure = min(1.0, 0.14 / port_vol20)`（不加杠杆，高波期自动减仓留现金）。

---

## 三、单项消融与组合对比（含 `o2o` 与 `c2c` 双口径）

### 1. 次日开盘成交（`o2o`，单边成本 0.05%，双边 0.10%）

| 方案 | 总收益 | 年化 CAGR | 最大回撤 | 年化波动 | Sharpe | **t 值** | H1/H2 Sharpe | 日均单边换手 | 逐年收益 (23 / 24 / 25 / 26) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 0. 基线（Mom25+MA200+Top3 等权） | +85.2% | 22.5% | -26.7% | 29.6% | 0.83 | 1.45 | 0.69 / 0.96 | 12.6% | +2.9% / +26.0% / +29.9% / +9.9% |
| 1a. 持有缓冲 `keep_k=5` | +76.7% | 20.6% | -28.2% | 28.2% | 0.80 | 1.40 | 0.73 / 0.87 | 4.9% | +0.9% / +22.5% / +37.4% / +4.0% |
| 1c. 固定每 5 日换仓 (RB5) | +88.0% | 23.1% | -24.4% | 27.1% | 0.90 | 1.57 | 0.95 / 0.88 | 5.6% | +3.1% / +34.4% / +20.0% / +13.0% |
| 1d. 固定每 10 日换仓 (RB10) | +129.2% | 31.4% | -25.5% | 26.4% | 1.17 | 2.03 | 1.25 / 1.12 | 3.9% | +3.1% / +40.8% / +28.5% / +22.8% |
| 2a. 波动率倒数加权 `InvVol20` | +102.5% | 26.2% | -23.1% | 28.1% | 0.96 | 1.68 | 0.82 / 1.09 | 15.1% | +2.2% / +26.0% / +40.5% / +11.8% |
| 2c. 风险调整打分 `Mom/Vol` + 等权 | +108.9% | 27.5% | -29.0% | 26.6% | 1.04 | 1.82 | 1.12 / 0.97 | 13.4% | +3.5% / +44.5% / +34.6% / +3.8% |
| 2d. `Mom/Vol` + `InvVol20` | +126.3% | 30.9% | -22.6% | 23.9% | 1.24 | **2.16** | 1.30 / 1.19 | 15.7% | +2.8% / +40.8% / +41.2% / +10.7% |
| 3a. 仅波动率目标 `VT=12%` | +48.3% | 13.9% | -11.3% | 13.6% | 1.02 | 1.78 | 1.07 / 0.98 | 10.2% | +2.9% / +20.5% / +14.2% / +4.7% |
| 3b. 仅波动率目标 `VT=14%` | +54.1% | 15.3% | -12.3% | 15.3% | 1.01 | 1.75 | 1.03 / 0.98 | 10.9% | +2.9% / +22.5% / +15.6% / +5.7% |
| 4a. 要求 `Mom25 > 0%`（负贡献） | +67.3% | 18.5% | -27.2% | 29.4% | 0.72 | 1.26 | 0.49 / 0.93 | 13.1% | +2.4% / +18.4% / +29.0% / +7.0% |
| 4b. 动量差 `Top3-Med > 3%`（负贡献） | +55.2% | 15.6% | -26.7% | 29.4% | 0.64 | 1.11 | 0.51 / 0.75 | 13.7% | +2.8% / +15.1% / +26.1% / +4.0% |
| 5a. 沪深300>MA200 择时降仓（负贡献） | +71.0% | 19.3% | -25.3% | 28.8% | 0.75 | 1.31 | 0.49 / 0.99 | 11.8% | +1.5% / +20.0% / +26.9% / +10.7% |
| 5c. 沪深300>MA60 择时降仓（负贡献） | +74.4% | 20.1% | -21.2% | 27.9% | 0.79 | 1.38 | 0.46 / 1.11 | 11.3% | +1.5% / +20.0% / +23.1% / +16.4% |
| C2. `keep5 + InvVol20 + VT12%` | +58.1% | 16.3% | -10.5% | 13.0% | 1.23 | **2.14** | 1.38 / 1.12 | 5.3% | +1.2% / +19.5% / +23.5% / +5.8% |
| C3. `keep5 + InvVol20 + VT14%` | +66.1% | 18.2% | -11.9% | 14.5% | 1.23 | **2.14** | 1.38 / 1.12 | 5.7% | +1.2% / +21.2% / +27.0% / +6.6% |
| C4. `RB5 + InvVol20 + VT12%` | +67.9% | 18.6% | -9.9% | 13.0% | 1.38 | **2.40** | 1.79 / 1.03 | 5.2% | +3.4% / +32.1% / +12.7% / +9.1% |
| **C5. `Mom/Vol + keep5 + InvVol20 + VT12%`** | **+69.0%** | **18.9%** | **-10.9%** | **13.3%** | **1.37** | **2.38** | **1.36 / 1.39** | **6.0%** | **+1.2% / +22.8% / +23.5% / +10.1%** |
| **C5-14（推荐）. `Mom/Vol + keep5 + InvVol20 + VT14%`** | **+82.1%** | **21.8%** | **-12.4%** | **14.7%** | **1.42** | **2.47** | **1.42 / 1.43** | **6.3%** | **+1.2% / +25.0% / +28.9% / +11.7%** |

### 2. 同日尾盘成交参照（`c2c`，单边成本 0.05%，与 lead 基线对齐）

- 基线（`Mom25+MA200+Top3 等权`）：总收益 `+92.7%`，年化 `24.1%`，MDD `-24.2%`，Sharpe `0.92`，`t=1.60`（`23:+4.1% / 24:+29.6% / 25:+34.1% / 26:+6.6%`）；
- `C2 (keep5+InvVol20+VT12%)`：`+57.9%`，年化 `16.2%`，MDD `-8.9%`，Sharpe `1.26`，`t=2.20`；
- `C3 (keep5+InvVol20+VT14%)`：`+66.6%`，年化 `18.3%`，MDD `-10.0%`，Sharpe `1.28`，`t=2.24`；
- `C5 (Mom/Vol+keep5+InvVol20+VT12%)`：`+72.7%`，年化 `19.7%`，MDD `-10.2%`，Sharpe `1.48`，**`t=2.58`**（`H1=1.51 / H2=1.46`，四年全正：`+2.1% / +21.6% / +25.6% / +10.6%`）。

### 3. 消融结论：哪些有效、哪些被证伪
1. **最核心的两根支柱是「风险平价（Mom/Vol + InvVol）」与「波动率目标控制（VT 12%–16%）」**：
   - 原版用原始动量等权，高波动行业（芯片/科创50/证券）把组合波动推到 29.6%，一旦风格切换即产生 `-26.7%` 回撤；
   - 改用 `Mom/Vol + InvVol` 直接消除高波品种的方差主导，Sharpe 从 `0.83` 跃升至 `1.24`（`t=2.16`）；再叠加 `VT=12%–16%` 限制组合总波动率，回撤直接腰斩至 `-10%~-13%`。
2. **「持有缓冲 `keep_k=4~6`」主要作用是砍半换手率**（`12.6% -> 4.9%~6.3%`），显著提升实盘可交易性与费后稳定性。
3. **被证伪的杠杆（加入反而变差）**：
   - **大盘择时降仓（沪深300 < MA200/MA120/MA60）**：单标的 `MA200` 已经起到趋势过滤作用，再用沪深300强制砍总仓位，会误杀黄金（`518880`）、纳指（`513100`）、银行（`512800`）等与沪深300低相关的独立强势趋势，使 `t` 降到 `1.29~1.38`。
   - **截面动量差过滤（`Top3 - Med > 3%/5%`）与 `Mom25 > 0` 硬门槛**：在趋势启动/温和上涨阶段经常因截面分化度不够而被迫空仓，大幅拉低长期收益与 `t` 值（`0.94~1.26`）。

---

## 四、参数邻域平滑性与去黄金/纳指敏感性（防过拟合检验）

### 1. 参数邻域网格（`o2o`, cost=0.05% 单边，除指定变化参数外同 `C5-14`）

- **`mom_n ∈ [15, 20, 25, 30]` × `VT ∈ [12%, 14%, 16%]`（全部 12 组全过 `t>=2.16` 且 `MDD<16%`！）**：
  - `mom=15`：`VT 12%/14%/16%` -> `t=2.30 / 2.27 / 2.16`，`MDD=-11.7% / -13.5% / -15.3%`，年化 `18.1%~19.7%`；
  - `mom=20`：`VT 12%/14%/16%` -> `t=2.65 / 2.68 / 2.67`，`MDD=-10.6% / -11.9% / -13.1%`，年化 `21.5%~25.9%`；
  - `mom=25`：`VT 12%/14%/16%` -> `t=2.38 / 2.47 / 2.48`，`MDD=-10.9% / -12.4% / -13.5%`，年化 `18.9%~23.9%`；
  - `mom=30`：`VT 12%/14%/16%` -> `t=3.07 / 3.01 / 2.86`，`MDD=-11.9% / -13.3% / -14.8%`，年化 `24.1%~26.5%`；
  - （仅当 `mom=40` 过于迟钝时 `t` 回落至 `1.56~1.72`，MDD 仍保持 `-12.7%~-16.7%`；可见 **15–30 日动量窗内是一片宽阔高原，绝非单点尖峰**）。
- **缓冲阈值 `keep_k ∈ [3, 4, 5, 6]`**（`mom=25, VT=14%`）：
  - `keep_k=3/4/5/6` -> `t=2.76 / 2.76 / 2.47 / 3.23`，`MDD=-12.9% / -11.7% / -12.4% / -9.8%`，年化 `21.8%~29.0%`，邻域全优。
- **长均线 `ma_n ∈ [150, 180, 200, 220]`**（`mom=25, keep5, VT=14%`）：
  - `ma_n=150/180/200/220` -> `t=2.77 / 2.58 / 2.47 / 2.49`，`MDD=-9.1% / -9.6% / -12.4% / -12.4%`，年化 `21.8%~23.5%`，高度平滑。

### 2. 纯 A 股 15 只 ETF 敏感性检验（剔除黄金 `518880` 与纳指 `513100`，`o2o` cost=0.05%）

为验证收益不是单纯靠 2023–2025 黄金/纳指牛市撑出来的，剔除这两只非 A 股核心资产后重跑：
- 纯 A 股基线（`Mom25+MA200+Top3 等权`）：总收益 `+62.4%`，年化 `17.3%`，MDD `-31.5%`，Sharpe `0.68`，`t=1.18`（2023 年 `-0.7%`）；
- **纯 A 股 `C5-14`（`Mom/Vol+keep5+InvVol20+VT14%`）**：总收益 **`+66.2%`**，年化 **`18.2%`**，MDD **`-10.6%`**（暴降 20.9 个百分点！），Sharpe **`1.22`**，**`t=2.13`**（`2023:-0.8% / 2024:+19.0% / 2025:+26.5% / 2026:+11.2%`）。
- 结论：即使完全去掉黄金与纳指，改进架构依然在纯 A 股 ETF 池上把 `t` 从 `1.18` 拉过 `2.13`、回撤从 `-31.5%` 压到 `-10.6%`。

---

## 五、完整可复现回测代码（Python，零外部依赖）

```python
import json, math, statistics

with open("/Volumes/colorful/chiheng/data/group-work/etf-long-3y.json") as f:
    raw = json.load(f)

data = {k: v for k, v in raw.items() if len(v) > 0}
codes = sorted(data.keys())
dates = [b["d"] for b in data[codes[0]]]
N = len(dates)
C = {k: [b["c"] for b in data[k]] for k in codes}
O = {k: [b["o"] for b in data[k]] for k in codes}
R_c2c = {k: [0.0] + [C[k][i] / C[k][i - 1] - 1 for i in range(1, N)] for k in codes}

def rolling_mean(arr, win):
    out, s = [None] * len(arr), 0.0
    for i, x in enumerate(arr):
        s += x
        if i >= win:
            s -= arr[i - win]
        if i >= win - 1:
            out[i] = s / win
    return out

def rolling_std(arr, win):
    out = [None] * len(arr)
    for i in range(win, len(arr)):
        out[i] = statistics.stdev(arr[i - win + 1 : i + 1])
    return out

def calc_metrics(daily_rets, dates_sub):
    n = len(daily_rets)
    eq, peak, mdd, by_year = 1.0, 1.0, 0.0, {}
    for dt, r in zip(dates_sub, daily_rets):
        eq *= (1 + r)
        peak = max(peak, eq)
        mdd = min(mdd, eq / peak - 1)
        y = dt[:4]
        by_year[y] = by_year.get(y, 1.0) * (1 + r)
    cagr = (eq ** (252.0 / n) - 1) * 100
    mean = sum(daily_rets) / n
    sd = statistics.stdev(daily_rets)
    sharpe = mean / sd * math.sqrt(252)
    t_stat = mean / (sd / math.sqrt(n))
    mid = n // 2
    h1 = (sum(daily_rets[:mid]) / mid) / statistics.stdev(daily_rets[:mid]) * math.sqrt(252)
    h2 = (sum(daily_rets[mid:]) / (n - mid)) / statistics.stdev(daily_rets[mid:]) * math.sqrt(252)
    return {
        "tot": (eq - 1) * 100, "cagr": cagr, "mdd": mdd * 100,
        "vol": sd * math.sqrt(252) * 100, "sharpe": sharpe, "t": t_stat,
        "h1_shp": h1, "h2_shp": h2,
        "yr": {y: (v - 1) * 100 for y, v in sorted(by_year.items())},
    }

def backtest(
    universe=None, mom_n=25, ma_n=200, top_k=3, keep_k=5,
    weight_mode="inv_vol", vol_win=20, score_mode="risk_adj",
    target_vol=0.14, port_vol_win=20, cost=0.0005, exec_mode="o2o",
):
    univ = universe if universe else codes
    ma_map = {k: rolling_mean(C[k], ma_n) for k in univ}
    vol_map = {k: rolling_std(R_c2c[k], vol_win) for k in univ}
    start = max(mom_n, ma_n, vol_win, port_vol_win)
    end_idx = N - 1 if exec_mode == "c2c" else N - 2
    weights, held_set = {k: 0.0 for k in univ}, set()
    rets, rdates, turnovers = [], [], []

    for t in range(start - 1, end_idx):
        scores, passed = {}, set()
        for k in univ:
            c_t, ma, v_t = C[k][t], ma_map[k][t], vol_map[k][t]
            mom = c_t / C[k][t - mom_n] - 1
            if ma is not None and c_t > ma:
                passed.add(k)
            scores[k] = (mom / (v_t * math.sqrt(252))) if (score_mode == "risk_adj" and v_t and v_t > 0) else mom

        ranked = sorted(passed, key=lambda k: scores[k], reverse=True)
        rank_of = {k: r + 1 for r, k in enumerate(ranked)}
        new_held = [k for k in ranked if k in held_set and rank_of[k] <= keep_k]
        for k in ranked:
            if len(new_held) >= top_k:
                break
            if k not in new_held:
                new_held.append(k)
        new_held = new_held[:top_k]

        base_w = {k: 0.0 for k in univ}
        if new_held:
            fill = len(new_held) / top_k
            if weight_mode == "inv_vol":
                ivs = {k: 1.0 / max(vol_map[k][t], 1e-4) for k in new_held}
                s_iv = sum(ivs.values())
                for k in new_held:
                    base_w[k] = fill * ivs[k] / s_iv
            else:
                for k in new_held:
                    base_w[k] = 1.0 / top_k
        held_set = set(new_held)

        exp_cap = 1.0
        if target_vol is not None and new_held:
            b_rets = [sum(base_w[k] * R_c2c[k][j] for k in new_held) for j in range(t - port_vol_win + 1, t + 1)]
            b_sd = statistics.stdev(b_rets) * math.sqrt(252)
            if b_sd > 1e-6:
                exp_cap = min(1.0, target_vol / b_sd)

        new_w = {k: base_w[k] * exp_cap for k in univ}
        to = sum(abs(new_w[k] - weights[k]) for k in univ) / 2.0
        turnovers.append(to)
        port_r = sum(
            new_w[k] * ((C[k][t + 1] / C[k][t] - 1) if exec_mode == "c2c" else (O[k][t + 2] / O[k][t + 1] - 1))
            for k in new_held
        ) - to * 2 * cost
        rets.append(port_r)
        rdates.append(dates[t + 1] if exec_mode == "c2c" else dates[t + 2])
        weights = new_w

    m = calc_metrics(rets, rdates)
    m["avg_to"] = sum(turnovers) / len(turnovers) * 100
    return m
```
