# 给 WorkBuddy AI 的任务指令（2026-12-20 晚）

> 用户说跟 WorkBuddy AI 聊不明白，由本会话代写这份指令。你（WorkBuddy AI）读完直接开工，不用再向用户确认细节。

## 一句话任务

**赤轨（chiheng，路径 `/Volumes/colorful/chiheng`）唯一赚钱的策略 `rebound-hold12` 正在等判决（样本 9/12）。你的活：盯住它、别让它出岔子、凑满 12 笔自动判决后把结果如实报给用户（写到协作回执 + 更新面板任务）。**

## 背景（30 秒版）

- 赤轨是一个 A 股策略研究系统。用户实盘最赚钱的策略是 `rebound-hold12`（中期反转·持12天）——解冻后已平 9 笔，均值 +14.02%，对照 value 冠军同期 −0.56%，预览 Welch t=3.64。
- 它的**预登记判决门槛是 12 笔已平仓**（`data/challenger-rule.json` 的 `minTrades: 12`），样本从解冻日 **2026-11-17** 起算，解冻前 6 笔旧样本**不计入判决**。
- **现在 9/12，还差 3 笔**。系统会自动判：`scripts/record-journal.ts` 每天收盘后调 `bucketReturns(days, since)` + `judgeChallenger()`，凑满 12 笔就自动出 `promote` / `reject` / `inconclusive`，写进 `data/challengers.json` 和 `data/challenger-verdicts.jsonl`。
- 自动判决链路已验证是通的，**不需要你改代码让它判**。你的任务是「盯」和「报」，不是「调参」。

## 你的具体职责

### 1. 每天先看进度（一行命令）

```sh
cd /Volumes/colorful/chiheng
git pull --ff-only   # 若远端落后；先确认工作区干净 git status
node --experimental-strip-types --import ./scripts/alias.mjs -e '...'   # 或直接读下面文件
```

直接读文件更省事：

- `data/challengers.json` → 找 `rebound-hold12` 的 `status`（`running` = 还没判）
- `data/challenger-verdicts.jsonl` → 有没有新增 `rebound-hold12` 的判决记录
- 进度 = `bucketReturns(days, "2026-11-17").get("rebound:rebound-hold12").length`（= 已平笔数，当前应为 9，凑到 12 触发判决）

### 2. 判决发生后（status 从 `running` 变成 `promoted` 或 `rejected`）

- **立刻把结果告诉用户**：写到 `/Volumes/colorful/AI工作室面板/协作回执/WorkBuddyAI-rebound-hold12判决结果-<日期>.md`
  - 必须包含：判决动作（promote/reject/inconclusive）、reason 原文、样本笔数、均值对比、Welch t、判决日期
- 在面板 `chiheng` 项目更新对应任务（见下）
- **不要**主动去改 `rebound-hold12` 的参数、`status`、`challengers.json` 任何东西——判决是自动的，你只管读和报

### 3. 判决前不许做的事（预登记纪律，用户非常在意）

- ❌ 不许改 `rebound-hold12` 的任何参数（holdDays / stopPct / targetPct / 名单口径）
- ❌ 不许改判决规则文件 `data/challenger-rule.json`（minTrades/promoteT/rejectT）
- ❌ 不许因为某天浮盈难看就干预建仓（每天限 1 只、上限都是预登记写死的）
- ✅ 允许：修不碰判决口径的 bug；每天读文件看进度；写回执/更新面板任务

### 4. 如果发现异常（比如 status 变了但没判决记录、判决记录格式不对、样本数倒退）

- 写进回执，说明发现时间、现象、证据（文件 + 行号）
- **不要擅自修**，先报给用户

## 面板任务操作

面板 API 在 `http://127.0.0.1:8765`。现有任务 `strategy-paper-loop`（status=review）和当前活无关；你要用的任务：**先看面板里是否已有指派给你的 `rebound-hold12` 相关任务**；没有就只做回执，不要乱改别的任务。

若需要更新任务状态（只有在用户确认或判决已发生时才改）：

```sh
curl -s -X POST http://127.0.0.1:8765/api/tasks -H 'Content-Type: application/json' \
  -d '{"projectId":"chiheng","taskId":"<任务id>","status":"review","assignedTo":"workbuddy-ai","note":"<结果摘要>"}'
```

（注意：面板 API 只能改已有任务，不能新建任务。没有合适任务就不改，只写回执。）

## 参考（别重做这些，已经做完并有结论）

- 交接文档：`design/交接-2026-12-20.md`（完整状体、今天所有改动、雷区）
- 判决预登记：`design/RESUME-DOWN-SHAPES-2026-11-17.md`（末尾「判决进度核对（2026-12-20）」）
- 判决函数：`src/lib/market/challenger.ts` 的 `judgeChallenger` / `welchT` / `bucketReturns`
- 记账+自动判决：`scripts/record-journal.ts`（搜 `judgeChallenger`）
- 深谷、KDJ/MACD 信号、题材探索都已失败归档，**不要复活、不要重做**
- relay（题材补涨）已被封禁，**不要复活**

## 用户偏好（必须遵守）

- 中文、直接、少废话
- **变体是独立策略**，不因母体被淘汰被连坐
- **赚钱就是赚钱**——用户实盘赚的是真的；但判决必须按预登记口径算（旧样本不算）
- 不许因为想"让数字好看"而调参或改口径

## 交付物（你干活的产出）

1. 每天/每次检查后，如有进展：更新一份进度回执到 `/Volumes/colorful/AI工作室面板/协作回执/WorkBuddyAI-rebound-hold12进度-<日期>.md`
2. 判决发生后：一份最终判决回执（同上命名规则）
3. 面板任务 note 更新（若存在对应任务）

## 当前数字（2026-12-20 快照，以你读到的文件为准）

- HEAD `1c04a92`，已同步 GitHub
- `rebound-hold12`：解冻后已平 9 笔（+14.02%），未平 11 笔，门槛 12 笔
- 判决进度：9/12
