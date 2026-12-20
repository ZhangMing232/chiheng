# 给 WorkBuddy AI 的任务指令（2026-12-20 晚，现状校正版）

> 用户说跟 WorkBuddy AI 聊不明白，由本会话（the coding assistant）代写。读完直接照做，不用再向用户确认细节。

## 一句话任务

**只做一件事：盯住 `rebound-hold12` 的预登记判决（现在 9/12 笔已平仓），等它凑满 12 笔自动判决后，把判决结果如实报给用户。判决之前：不改它的参数、不改判决规则、不从结果倒推。其他方向（深谷、KDJ、题材、relay）都已失败或封禁归档，不要再捡。**

## 当前真实状态（2026-12-20 晚）

- 仓库 `/Volumes/colorful/chiheng`，基线以 `git rev-parse --short HEAD` 为准，已同步 GitHub，工作区干净。
- 测试：`npm test` 全绿（scripts 322 全过；TS 1850 = 1847 pass / 3 skip / 0 fail）；`npx tsc --noEmit -p tsconfig.json` 通过。
- `rebound-hold12`（中期反转·持12天）：
  - 预登记在 `design/RESUME-DOWN-SHAPES-2026-11-17.md`，样本从解冻日 **2026-11-17** 起算，解冻前 6 笔旧样本**不计入判决**。
  - 已平 **9 笔**（门槛 `minTrades: 12`，差 3 笔），均值 **+14.02%**（扣费），对照 value:champion 同期 61 笔 −0.56%，预览 Welch t=3.64（未正式判决）。
  - 未平 11 笔；`data/challengers.json` 里 status = `running`。
  - 自动判决：`scripts/record-journal.ts` 每日用 `bucketReturns(days, since)` + `judgeChallenger()`；凑满 12 笔自动出 promote / reject / inconclusive，写 `data/challengers.json` + `challenger-verdicts` 留档。**链路已验证通，不用改代码让它判。**

## 已经做完的（你之前已经做过，别重复）

- `scripts/monitor-verdict-progress.ts` + `npm run monitor:verdict` 只读监控已存在（输出：9/12、status=running、均值 +14.02% vs −0.56%、预览 t=3.64）。
- 赤轨日报（`scripts/resume-progress.ts`）已带「rebound-hold12 判决进度 x/12」进度行。
- WorkBuddy 自动化（工作日 16:00 只读提醒）已配置。
- `data/capital-budget.json` 的 `maxTotalRisk` 总风险闸已落地（未配则行为不变，不是本轮任务）。
- 深谷 v3（只验 H4）、低估值 Regime H1 已预登记但**未运行**，确认窗口是 2026-12-18 之后，**还没到点，不要提前跑**。

## 你接下来要做的

### 1. 每天（或工作日 16:00 自动化触发时）看一次进度

```sh
cd /Volumes/colorful/chiheng
npm run monitor:verdict
```

只看、只报，不改任何东西。输出里 status 还是 `running`、进度 < 10/12 → 一句话说明即可，不用写长回执。

### 2. 判决发生后（status 从 `running` 变成 `promoted` / `rejected` / `inconclusive`）

**立刻写一份回执**到 `/Volumes/colorful/AI工作室面板/协作回执/WorkBuddyAI-rebound-hold12判决结果-<日期>.md`，必须包含：

- 判决动作（promote / reject / inconclusive）和 `reason` 原文
- 样本笔数、均值对比（vs value:champion）、Welch t、判决日期
- 一句给用户的直白话解读（通过 = 研究证据，不等于实盘授权/保证收益；不通过 = 按预登记归档）

同时更新面板任务（若已有对应任务；面板 API 只能改已有任务，不能新建，没有就不新建）：

```sh
curl -s -X POST http://127.0.0.1:8765/api/tasks -H 'Content-Type: application/json' \
  -d '{"projectId":"chiheng","taskId":"<已有任务id>","status":"review","assignedTo":"workbuddy-ai","note":"<结果摘要>"}'
```

### 3. 判决前不许做（预登记纪律，用户非常在意）

- ❌ 不改 `rebound-hold12` 任何参数（holdDays / stopPct / targetPct / 名单口径）
- ❌ 不改 `data/challenger-rule.json`（minTrades / promoteT / rejectT）
- ❌ 不因为某天浮盈难看就干预建仓（每天限 1 只等上限都是预登记写死的）
- ❌ 不在判决前提前宣布「通过 / 失败」
- ✅ 允许：修不碰判决口径的 bug；读文件看进度；写回执；更新面板任务

### 4. 发现异常（status 变了但无判决记录、样本数倒退、文件格式不对）

写进回执，说明时间、现象、证据（文件 + 行号），**先报用户，不擅自修**。

## 不要做的事（已归档，别复活）

| 方向 | 结论 | 依据 |
|---|---|---|
| 深谷 v1 | 修前视后负超额（−0.65pp / t=−0.36），失败归档 | `design/深谷策略-交接文档.md` |
| 深谷 v2 | H1 方向错、H2 样本外 t=1.65 未达标，不成立 | `design/深谷MA5-v2-预登记.md` |
| 深谷 v3 | 已预登记只验 H4，确认窗口 2026-12-18 后 120 个完整交易日，**未到点不跑** | `design/深谷MA5-v3-预登记-2026-12-20.md` |
| KDJ/MACD 信号 + 特征搜索 + 题材探索 | 训练期无效/样本外不达标，全部归档 | `design/KDJ-MACD-信号搜索-预登记.md` |
| relay（题材补涨/短线腿） | 被白皮书 §3.4 封禁，用户拍板不要了，已全链路关 | `design/每日推送整理方案.md` |

## 用户偏好（必须遵守）

- 中文、直接、少废话
- **变体是独立策略**，不因母体淘汰被连坐；显示具体策略 ID，不只显示母策略中文名
- **赚钱就是赚钱**——用户实盘赚的是真的；但判决必须按预登记口径算（旧样本不算）
- 不许为了让数字好看而调参或改口径
- 加任何推送前先盘已有机制，别和现有重复

## 参考文件

| 文件 | 作用 |
|---|---|
| `design/交接-2026-12-20.md` | 完整交接（含 WorkBuddy 后续追加的 E~K 节：日报进度行、幸存者偏差、Regime H1、只读监控、深谷 v3、总风险闸、工程质量） |
| `design/RESUME-DOWN-SHAPES-2026-11-17.md` | rebound-hold12 预登记 + 判决进度核对（2026-12-20） |
| `src/lib/market/challenger.ts` | `judgeChallenger` / `welchT` / `bucketReturns` / `verdictProgressOf` |
| `scripts/record-journal.ts` | 记账 + 每日自动判决（搜 `judgeChallenger`） |
| `scripts/monitor-verdict-progress.ts` | 只读监控入口（`npm run monitor:verdict`） |
| `data/challengers.json` | 策略状态（rebound-hold12 status） |
| `data/challenger-verdicts.jsonl` | 判决留档 |
| `data/challenger-rule.json` | 判决规则（minTrades=12, promoteT=1.5, rejectT=-1.5） |

## 当前数字快照（以你读到的文件为准）

- HEAD：`4372e1e`（会随提交变化，以 git 为准）
- rebound-hold12：status=running，解冻后已平 9/12，均值 +14.02%，对照 −0.56%，预览 t=3.64
