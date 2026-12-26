# LedgerScout 私人投研合伙人 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户不选股票也能从一句观察出发，得到一项值得继续的调查、最强反例和下次检查信号，在新证据出现时复核自己的判断。

**Architecture:** 在现有美股发现服务中增加 `explore` 作业和独立的观察版本。复用 `DiscoveryBudget`、任务互斥、证据快照、受限网页读取和手动恢复。观察可以没有证券或事实引用，原有 `scan → handoff → thesis → review` 继续执行原校验。

**Tech Stack:** Node.js ≥22.19.0、TypeScript、node:sqlite、现有 Pi / DeepSeek、React / Vite、node:test、已有 Playwright。无新外部服务或运行依赖。

**Spec:** [从一句观察开始](../specs/2026-12-26-observation-research-design.md) · 2026-12-26 · 三阶段已在本地功能分支实现，真实材料试用尚未开始。

## 本地实施记录

- 从 `main` 的 `1a0307c` 建立 `feat/observation-research`。保留原工作区计算及核验改动。分工开发，按模块合并提交，提交边界与下文原建议略有不同。
- 已完成 A、B、C 的离线实现。后端使用真实 HTTP、SQLite、Pi 与受控离线回复。浏览器覆盖桌面与 390 像素宽度、无密钥记录、授权检索、中断与恢复、跨季复核和个股预填。真实模型质量、盲选及两周后主动回访尚未测量。
- 复核通过原文片段和完整来源指纹区分变化与材料减少。重列、不可比是文中出现对应措辞时的检查提示。单个公司、客户或角色的判断都可能有误，仍需用户打开原文。
- 引文按本轮统一编号，保留正确匹配在片段内的字符偏移。复核只给综合步骤发送上版个人判断与信号。旧缺口本机继承。
- 最终离线验收使用 Node 24.22.3。原基线 665 项通过、2 项可选分词器测试跳过。本次新增 57 项后端测试，启用 `LEDGERSCOUT_TEST_TOKENIZER=1` 后 724 项全部通过。前端 31 项全部通过。类型检查、打包、观察、历史、通用研究、链上离线浏览与断电恢复回放均通过。
- 另从 `56ea0d2` 导出仅含提交内容的独立目录，验证不依赖原工作区的未提交修改。类型检查、构建、61 项观察与互斥测试、31 项前端测试、观察全流程浏览器回放通过。
- 可用 [离线演练与试用表](../../observation-pilot.md) 查看对照方法。

## Global Constraints

- 真实与演示隔离。本地单用户，白灰蓝对话工作台。每条观察 1–4000 字符，观察周期 12 或 24 个月。零证券可保存，零材料仅提出假设。对外没有自动交易或收益排名。
- 全站单运行槽。每个作业总上限为 15 次模型、12 次工具、32 次数据 HTTP、300 秒，模型单次 35 秒。先持久化预留，后请求。取消、重启和显式恢复均沿用原授权及累计预算。
- 验证限 2 份纯文本，合计 16000 UTF-8 字节，每份 64 段。最多 3 家已核验缓存公司，每家 2 份正文。原目录 30、股票池 10、显式更新每批 5、公司扫描每批 10 的限制不变。
- 联网默认关闭。一条用户确认的 Wiki 或 Brave 关键词，最多 200 字符、75 词、5 个候选、3 页正文，每页 15000 UTF-8 字节。候选摘要不可引用，网页与粘贴材料不能授予证券身份。
- 浏览、保存、拒绝、确认和未更新的本机回访零外呼。真实验证显式启动。无新证据不调用模型。日期、来源、范围和缺失按实际情况展示，旧观点不成为新事实。

## Review Focus

1. 空数据库、无密钥或第一个模型请求失败后，原话可找回，无伪造案例。任务 1–3。
2. 纯反证、否定句、免费条款和重复转载不会因缺少 AI 关键词或正向论点而消失。任务 4–6。
3. 取消发生在第三角色已完成而尚未综合时，恢复只做剩余工作，不扩大已授权资料和预算。任务 2、5。
4. 两个页面同时确认、同文重新抓取、同一期间换口径和到期无新增时，历史与旧缺口都保留。任务 7。
5. 用户贴了一个股票代码、切换了公司或网页中出现公司名，不会凭此取得公司快照权限或自动调用供应商。任务 4、8。

---

## 交付顺序与分工

| 里程碑 | 拿到的可用成果 | 依赖和并行边界 | 建议工作量 |
|---|---|---|---|
| A · 找问题 | 空库保存、拆解、重启找回 | 1 → 2 → 3。先试自己的第一条观察 | 3–4 人日 |
| B · 选方向 | 只换一条材料，能解释为何改变取舍或暂缓 | 任务 2 后，3、4、5 可分工。任务 6 负责汇合 | 4–6 人日 |
| C · 回来看 | 保留旧判断、接受或拒绝复核、按需移交公司 | 6 后做 7、8，再由 9 统一验收 | 3–5 人日 |

工作量是规划估算，合计 10–15 人日，排除两周个人试用和外部数据等待。A 交付就能试用，B 可以用两段粘贴材料独立演示。每次只推进到下一个可试用版本。若第一版无法提出值得追问的问题，优先改问题和输出，再投更多数据源。

**Swarm 执行。** 主负责人先固定契约，独占 `discovery-service.ts`、`discovery-store.ts` 和跨模块接线。其余三条工作线分别负责交互和离线浏览器、取证、角色与验收样例。共享文件由主负责人合入。每次交付由未写该模块的成员做独立复核。产品内各角色顺序执行，开发分工不改变产品并发约束。

**为何放在发现服务。** 该服务已有固定快照和逐阶段记账。保留通用研究的无材料等待、同会话同材料语义，借用其网页读取能力。`DiscoveryJob` 的成员和公司列表允许为空，新作业需要独立的输入、阶段和输出校验。禁止伪造 CIK、临时股票或把观察硬塞进 `ThesisInput`。

## 文件与契约

下文路径前缀 `E = packages/equity-data`、`W = packages/web-server`、`U = apps/research-prototype`。所有命令从仓库根目录执行。所有命名均为计划新增，原有类型和函数明确标出。

| 文件 | 单一职责 |
|---|---|
| `E/src/observation-types.ts`、`E/src/discovery-types.ts` | 新增观察协议、输入验证及 `explore` 扩展。旧作业无需新字段 |
| `W/src/observation-store.ts`、`W/src/discovery-store.ts` | 共用 discovery.sqlite 和事务，管理观察、作业关联、决定与版本 |
| `W/src/observation-runtime.ts`、`W/src/observation-roles.ts`、`W/src/observation-evidence.ts` | 执行阶段、角色输入和取舍、材料冻结与引文检查 |
| `W/src/observation-routes.ts`、`W/src/discovery-service.ts` | 子路由、共享锁和恢复、用户确认、对浏览器的安全投影 |
| `U/src/ObservationWorkspace.jsx`、`U/src/ObservationBrief.jsx`、`U/src/ObservationReview.jsx` | 输入与回访、取舍与证据、版本对照。复用 `discovery-api.js` |
| `W/test/observation-*.test.ts`、`W/test/fixtures/observations.ts`、`U/scripts/verify-observation-offline.mjs` | 固定材料、离线模型、真实本地 HTTP / SQLite、浏览器验收 |

### 共享数据结构

```ts
type Observation = { id: string; question: string; createdAt: string; version: number }
type TextNote = { title: string; text: string }
type ExploreInput = { observationId: string; expectedVersion: number; mode: 'frame' | 'verify';
  notes: TextNote[]; web?: WebGrant; priorJobId?: string }
type Signal = { subject: string; basis: string; period: string; supports: string;
  weakens: string; ifMissing: string }
type Passage = { id: string; sourceId: string; kind: 'note' | 'web' | 'filing';
  title: string; text: string; hash: string; start: number; fetchedAt: string;
  publishedAt?: string; url?: string; symbol?: string; chunkId?: string }
type Ref = { passageId: string; quote: string }
type Finding = { id: string; attribution: 'issuer' | 'customer' | 'other' | 'unknown';
  inference: string; refs: Ref[] }
type Role = 'industry' | 'business' | 'challenge'
type RoleResult = { role: Role; findings: Finding[]; hypothesis: string; gaps: string[] }
type Brief = { decision: 'hypothesis' | 'investigate' | 'defer'; focus: string;
  alternative: string; rationale: string; pro: string[]; contra: string[];
  signal: Signal; gaps: string[]; suggestedQueries?: { buyer: string; seller: string } }
type ExploreState = { stage: 'frame' | 'collect' | Role | 'synthesis' | 'done';
  passages: Passage[]; roles: Partial<Record<Role, RoleResult>>; brief?: Brief;
  materialKey?: string; outcome?: 'unchanged' | 'insufficient' | 'draft' }
type ObservationVersion = { observationId: string; version: number; jobId: string;
  confirmedAt: string; view: string; signal: Signal; nextCheck: string;
  horizonMonths: 12 | 24; gaps: string[] }
type DecisionInput = { jobId: string; expectedVersion: number } & (
  | { decision: 'reject' }
  | { decision: 'accept'; edit: Pick<ObservationVersion, 'view' | 'signal' | 'nextCheck' | 'horizonMonths'> }
)
```

`WebGrant` 沿用 `packages/agent-runtime/src/research/contracts.ts` 的 `{provider:'wiki'|'brave',query:string}`。`DiscoveryInput.explore?: ExploreInput` 冻结提交，`DiscoveryJob.explore?: ExploreState` 记录进度，`job.input.question` 从观察原话读取。`pro/contra` 是本作业已验证的 Finding ID。`ObservationVersion.view` 是用户个人表述，不能改写引文。阶段收集的搜索回执与快照字段在任务 4 补全。

### 预检与实测基线

2026-12-26，HEAD `1a0307c` 加当时已有的未提交改动。默认终端为 Node 18.20.3，借用本机已有 Node 24.22.3 进程执行下列离线检查，68 项后端、6 项前端通过。没有运行真实供应商或新功能。开工时重新核对 `node -v`、`git status --short`。保留现有计算与验证改动，避免整树暂存。

```sh
node --import tsx --test packages/web-server/test/discovery-*.test.ts packages/web-server/test/research-search.test.ts packages/web-server/test/task-concurrency.test.ts
node --test apps/research-prototype/tests/discovery-api.test.mjs
```

## A · 找问题

### Task 1 · 空库也能保存一条观察

**文件**　新增 `E/src/observation-types.ts`、`W/src/observation-store.ts`、`W/test/observation-store.test.ts`。修改 `E/src/discovery-types.ts`、`W/src/discovery-store.ts`。

**接口**　`DiscoveryStore.observations` 由同一个 `DatabaseSync` 构造。提供 `create(question:string): Observation`、`get(id:string): Observation | undefined`、`list(before?:number): {items:Observation[],next?:number}`、`jobsFor(id:string): string[]`。`parseExplore(value:unknown): ExploreInput` 在服务端执行白名单校验。

- [x] 先写 `empty library`、`upgrade v1`、`no invented securities` 三个测试。断言 `assert.equal(store.observations.create('一个人能同时指挥多个 AI').version,0)`，重启后原话一致，创建第 21 个作业后第一条仍可定位。空白、4001 字符、冒填版本与伪造成员均拒绝。
- [x] 运行 `node --import tsx --test packages/web-server/test/observation-store.test.ts`，确认因新契约缺失失败。
- [x] 将 `explore` 加入作业类型和 `writeJob` 白名单。只允许该类型拥有两处扩展字段，输入不可变。观察 ID 用 `obs_` 加 UUID。`frame` 拒绝材料、证券和网络授权。旧作业保持可读。
- [x] 将 `discovery.sqlite` 从 v1 升到 v2。旧库先在事务外 `VACUUM INTO` 唯一备份并校验可读，再在同一事务建 `observations(id,question,created_at)`、`observation_jobs(job_id,observation_id)`、`observation_versions(observation_id,version,body,hash)`、`observation_decisions(job_id,body,hash)`。前三者分别按 id、job_id、双列主键唯一，决定按 job_id 唯一。空库先走原建表。未知版本、备份失败停止，禁止删库重建。
- [x] 将作业和观察的关联放进 `writeJob` 同一事务，含恢复子作业。版本号从确认记录取最大值，初始 0。列表每页 20 条，按 rowid 倒序，详情用关联表按 ID 取，不能依赖 `DiscoveryStore.jobs()` 最近 20 条。测试备份仍有旧观点、迁移失败可重开旧库。
- [x] 重跑目标测试和 `node --import tsx --test packages/web-server/test/discovery-store.test.ts`，全部通过后按文件单独提交 `feat(discovery): persist observations without a security`。

### Task 2 · 无材料也能完成第一次拆解

**文件**　新增 `W/src/observation-runtime.ts`、`W/src/observation-routes.ts`、`W/test/observation-frame.test.ts`。修改 `W/src/discovery-service.ts`、`W/src/discovery-runtime.ts`、`W/test/task-concurrency.test.ts`。

**接口**　以下路径统一在 `/api/equity/discovery` 下。`runObservation(options: ObservationOptions): Promise<DiscoveryJob>` 接收 `job, request, signal, save, secrets`，类型沿用 `runDiscoveryTask` 相应字段。使用 `newDiscoveryJob('explore',input)` 并在首次保存前初始化阶段。

| 请求 | 输入 | 返回 |
|---|---|---|
| `POST /observations` | `{question}` | 201，Observation。无模型也能保存 |
| `GET /observations?before=N` | 可省略游标 | 200，观察列表和下一游标 |
| `GET /observations/:id` | 本机 ID | 200，`{observation,jobs,versions}`，仅返回结果、状态和引用索引 |
| `POST /observations/:id/run` | `{mode:'frame',expectedVersion}`，任务 6 增加 verify | 202，`{jobId}`。缺模型 503，版本冲突 409 |

- [x] 用 `support.ts` 的临时服务器和假模型写 `one frame`，断言 `assert.deepEqual([models,dataHttp,job.symbols.length],[1,0,0])`、`assert.equal(job.explore.brief.decision,'hypothesis')`、`pro/contra` 均为空。无密钥时先存再运行，验证 201 → 503 → GET 仍有原话。旧 `/scan` 空库仍会被拒绝。
- [x] 运行 `node --import tsx --test packages/web-server/test/observation-frame.test.ts`，确认新路由尚不存在。
- [x] 在 `guarded` 和 `start` 内接入子路由和 `explore` 分支。同步占用准备槽再进入异步检查。沿用 `only`、`safe`、`externalBusy`、`/cancel`、`/resume`，不启动第二个运行器。GET 详情和 `/state` 只投影该作业 ID、阶段、状态、用量、结果和缺口，`activeJob` 同样不得包含私有输入。
- [x] 用 `DiscoveryBudget.model` 一次返回 `focus, alternative, rationale, signal, gaps`，可附买方和卖方各一条建议检索词。建议只用于选择，不是联网授权。程序固定假设标签和空引用，禁止证券候选与事实栏。非法输出记录失败，保留原话。每个阶段在请求前预留，解析完成后持久化结果和下一阶段。完成阶段不回退。
- [x] 在并发测试加入观察作业及对应的取消路径。验证与链上、通研、公司和发现更新双向互斥，重启将 loading 标为 interrupted，同一父任务只允许一次显式恢复。
- [x] 重跑上述测试和 `node --import tsx --test packages/web-server/test/task-concurrency.test.ts`，均通过后提交 `feat(discovery): frame an observation in one bounded request`。

### Task 3 · 把观察放在公司列表前

**文件**　新增 `U/src/ObservationWorkspace.jsx`、`U/src/observation.css`、`U/tests/observation-api.test.mjs`、`U/scripts/verify-observation-offline.mjs`。修改 `U/package.json` 和 `U/src/` 下的 `main.jsx`、`LiveApp.jsx`、`EquityApp.jsx`、`DiscoveryApp.jsx`、`discovery-api.js`。

**接口**　`discoveryApi.createObservation(question)`、`observations(before?)`、`observation(id)`、`runObservation(id,body)` 对应任务 2。`ObservationWorkspace({api,busy,action,activeJob})` 复用现有 `DiscoveryApp` 的单次提交锁和进度刷新。

- [x] 先写请求测试和空库浏览器脚本。断言 `assert.equal(body.question,'一个人可以同时指挥好几个 AI')`、`assert.equal('symbols' in runBody,false)`。桌面及 390px 宽度的主输入与两个按钮可用。无密钥只保存，启用离线模型后拆解，重启可找回。
- [x] 运行 `node --test apps/research-prototype/tests/observation-api.test.mjs`，确认新 API 缺失。
- [x] 为 `?mode=live&domain=us-equity&tab=discover` 增加白名单直达和独立侧栏入口。离开美股时清理 tab。保留旧市场默认入口、演示入口和已有所有页签。发现页把公司选择及准备状态放在可展开的「按公司扫描」。不能用 `coverage.prepared` 禁用观察。
- [x] 接入「只记下来」与「先拆解」。新建成功后复用 observation ID，重试不得重复新建。既有观察修改提问时默认另存一条，禁止改写旧原话。空闲不轮询，切换记录时丢弃过期响应，其他页签将 explore 显示为「观察研究」。
- [x] 按 `verify-research-offline.mjs` 的临时目录与本机 HTTP 模式接入 `test:observation-offline`，脚本使用注入模型和拒绝外访的 fetch。重跑 API 测试、`npm run ui:build` 和 `npm --prefix apps/research-prototype run test:observation-offline`，通过后提交 `feat(ui): start discovery from a personal observation`。
- [ ] **A 试用**　请第一位使用者只讲一个最近注意到的变化。记录是否能在 60 秒内说出一个愿意花时间查的问题。若答案只重复了原话，先改拆解，不扩大扫描范围。

## B · 选方向

### Task 4 · 冻结用户允许的材料，给反例留位置

**文件**　新增 `W/src/observation-evidence.ts` 和 `W/test/observation-evidence.test.ts`。补充 `E/src/observation-types.ts` 的收集回执。只调用已有 `research-web.ts`、`research-search.ts`、`packages/agent-runtime/src/research/web-tools.ts` 和 `DiscoveryStore.document`。

**接口**　`collectPassages(job:DiscoveryJob,docs:DiscoveryDocument[],reader:WebReader,budget:DiscoveryBudget):Promise<Passage[]>`、`checkRefs(refs:Ref[],sent:Passage[]):Ref[]`、`materialKey(passages:Passage[]):string`。`ExploreState.collection?: {hits?:WebHit[]; pages:{index:number; text:string; fetchedAt:string; truncated:boolean}[]; failed:number[]; frozen:boolean}` 仅存本机。`WebHit`、`DiscoveryDocument` 沿用原类型。

- [x] 建立离线网页、已核验缓存和粘贴材料三种样例。断言 `assert.equal(callsWithoutGrant,0)`、`assert.equal(searchCalls,1)`、`assert.ok(readCalls<=3)`、`assert.throws(()=>checkRefs([{passageId:'unread',quote:'免费'}],sent))`。加入 16001 字节、伪造授权、摘要含答案但正文未提、只在末段提免费、数字 12 与 112 混淆等反例。
- [x] 运行 `node --import tsx --test packages/web-server/test/observation-evidence.test.ts`，确认取证函数缺失。
- [x] 校验纯文本只含 title 和 text，标题 1–100 字符。按任务 1 上限处理。公司材料限定在本次 `FrozenCompany.documentIds` 中并核对 symbol、CIK 和哈希。授权检索复用 `validGrant/validHits/researchWeb`，顺序读取前 3 个不同的合规候选。只用服务端返回的 URL，拒绝客户端网址、密钥、候选摘要与材料中的操作指令。每次外部读取先记 `budget.tool()` 和 `budget.http(15000)`，完成后 `settleHttp()` 并保存回执。恢复不重新请求已记录的候选和正文。
- [x] 记录 `sourceId`、正文哈希、时间与原文位置，start 用 JS 字符串偏移，end 为 start + text.length。截断在句界附近，任何裁剪都保留缺口。总计最多 12 段，每段最多 500 个 Unicode 码点。先给每份有匹配的来源一个位置，再按问题词、收费与成本、否定及替代条款轮流补位。匹配包含中英文免费、打包、限额、折扣、续约和成本。仅有反证也可入选。
- [x] 从实际送入模型的片段精确匹配引文，回填原文，拒绝越界或未读文本。按已知原始出处和相同正文折叠重复展示，来源不明保持未知。`materialKey` 对来源稳定标识和已送片段内容哈希排序去重，排除临时 ID、抓取时刻和排序。确认相同内容重复抓取命中，换一个关键字或统计范围不命中。
- [x] 重跑新测试及 `node --import tsx --test packages/web-server/test/research-search.test.ts`，通过后提交 `feat(discovery): freeze bounded observation evidence and exact quotes`。

### Task 5 · 三份独立判断，只合成一个优先问题

**文件**　新增 `W/src/observation-roles.ts`、`W/test/observation-roles.test.ts`、`W/test/fixtures/observations.ts`。接口只依赖任务 1–2 的协议。并行开发用构造好的 `Passage[]`。任务 6 注入正式引用校验。

**接口**　`runRoles(job:DiscoveryJob,budget:DiscoveryBudget,request:RequestModel,validate:(refs:Ref[],sent:Passage[])=>Ref[],prior?:ObservationVersion):Promise<Brief>`。`job.explore.roles` 保存已完成角色。合成只准引用当前有效的 `Finding.id`，上版观点仅供最后比较。

- [x] 写 `blind challenge` 和 `resume before synthesis`。在商业稿写入独有标记，断言 `assert.ok(!challengePrompt.includes('business-private'))`、`assert.deepEqual(calls,['industry','business','challenge','synthesis'])`。中断后新子任务的 `assert.deepEqual(resumeCalls,['synthesis'])`。验证反方单独命中的免费条款保留、同源复述不算独立、伪造引文与不存在的 ID 不通过。
- [x] 运行 `node --import tsx --test packages/web-server/test/observation-roles.test.ts`，确认缺失执行器。
- [x] 顺序调用 `budget.model`，每个角色新建消息，只传原问题、同一批有界原文和各自职责。产业看直接与间接受益路径，商业看付款方、收费单位和变动成本，反方找可共存的解释和能区分两者的证据。每方最多 3 条发现，每条 1–2 条原文。无引用只能写入 hypothesis 或 gaps。由程序分配 `role:index` ID，按实际请求内容校验。
- [x] 第四次调用只选主线、次选、理由、正反 ID 和一个 Signal。事实区由服务端从 ID 回填原句。推断与个人表述单列。收款证据不能填利润，集团收入不能填产品收入。拒绝未提供的数字、跨角色错引、忽略已命中的反证。无有效正证时只可 defer，未找到反证时不许写已排除风险。
- [x] 已完成的角色和下一阶段一起持久化。角色输出缺失或综合无效时保留已有引文与缺口，不补写该角色，不产生可确认的完整判断。取消或请求失败走现有可恢复状态，预算耗尽为 exhausted。检查恢复前后的请求、用量和时间累计。
- [x] 重跑本任务测试和 `node --import tsx --test packages/web-server/test/discovery-runtime.test.ts`，通过后提交 `feat(discovery): isolate research roles and retain counterevidence`。

### Task 6 · 有证据的研究结果与回放

**文件**　修改 `W/src/{server,equity-service,discovery-service,observation-routes,observation-runtime,discovery-store}.ts`、`U/src/{ObservationWorkspace.jsx,discovery-api.js,observation.css}` 及任务 3 离线脚本。新增 `U/src/ObservationBrief.jsx`、`W/test/observation-verify.test.ts`。

**接口**　`POST /observations/:id/run` 新增 `{mode:'verify',expectedVersion,notes?,symbols?,web?}`，至少选一类材料。`GET /observations/:id/jobs/:jobId/passages/:passageId` 仅可读取该观察该轮实际引用的原文及定位。`ObservationBrief({brief,roles,onOpen})` 由 ID 还原证据，拒绝解析模型 HTML。

- [x] 用同一原话创建「额外测试分钟实际付费」和「包年闲置」两份离线脚本。固定其他字段，断言 `assert.equal(paid.decision,'investigate')`、`assert.equal(included.decision,'defer')`、`assert.equal(models,4)`，错误归属和未引用的片段返回 404。明确这是流程回放，措辞选择能力由任务 9 独立测。
- [x] 运行 `node --import tsx --test packages/web-server/test/observation-verify.test.ts`，确认 verify 尚未接入。
- [x] 传递 `createWebServer` 的 `options.search` 至 `EquityServiceOptions` 和发现服务，按本轮生成 `researchWeb`。用户明确选择公司后才走 `freeze`，按问题匹配材料优先、同分取最近，最多两篇并冻结 ID。无公司时不查 `coverage.prepared`。旧 scan 保持原有门槛。沿用密钥过滤，授权缺失或正文失败不能退回猜测。
- [x] 在 collect 阶段冻结材料，存完再执行角色。零可读证据返回 `partial + insufficient`，不调用角色、不确认。只有部分来源成功时仍列出失败来源和未读范围。有效拆解或综合结果保存为 `stage:'done',outcome:'draft'`。恢复时核验已存材料、角色结果和旧快照一致，禁止替换已完成输出。GET 列表、作业详情和美股活动状态均隐藏原始 notes、网页回执与模型消息。
- [x] 在观察页允许直接「用材料验证」。搜索输入独立、默认关闭，列实际发送范围。点选建议只填入可编辑关键词，确认提交才授予本轮检索权，断言未勾选时 `web` 字段缺席。结果首屏只显示主选或暂缓、最强替代解释、下一信号。展开查看三方结果、缺口、来源、阶段和计数。接入取消、显式恢复和证据面板。旧公司材料通过已绑定原文定位，网页与笔记使用本轮只读片段。
- [x] 重跑验证测试、`npm run typecheck`、`npm run ui:build` 和浏览器脚本。检查反方单独命中、调换输入顺序、取消后重启、无意外外访。通过后提交 `feat(discovery): connect evidence-backed observation research`。
- [ ] **B 试用**　让使用者打开导致判断变化的那条引文，能指出为什么同样的使用量增长可以产生不同结果。若无法解释，先修来源和取舍展示。

## C · 回来看

### Task 7 · 确认、复核和长期记忆

**文件**　修改 `W/src/{observation-store,observation-routes,observation-runtime}.ts`、`E/src/observation-types.ts`、`U/src/{ObservationWorkspace.jsx,discovery-api.js}` 及离线脚本。新增 `W/test/observation-review.test.ts`、`U/src/ObservationReview.jsx`。

**接口**　`POST /observations/:id/decisions` 接收 `{jobId,expectedVersion,decision:'accept'|'reject',edit?}`。`edit` 仅允许 `view,signal,nextCheck,horizonMonths`，accept 需合法检查日期和观察周期。`decide(id:string,input:DecisionInput):ObservationVersion | null` 由 `ObservationStore` 事务处理。`GET /observations/:id` 包含已决定的状态。

- [x] 写 `no new evidence`、`restated quarter` 和 `duplicate decision`。断言 `assert.equal(modelDelta,0)`、`assert.deepEqual(afterReject.versions,[v1])`、`assert.equal(afterTwoAccepts.versions.length,2)`。相同旧材料换抓取时间、同期间重列、口径切换、删除唯一反证和两页同时确认分别回放。
- [x] 运行 `node --import tsx --test packages/web-server/test/observation-review.test.ts`，确认缺少事务与复核逻辑。
- [x] 允许跟踪标明 hypothesis 的问题，或材料验证所得的 investigate / defer。只接受本观察中 `outcome:'draft'` 的 completed 或 partial 作业，partial 必须保留缺口。首次接受写 v1。事务内先按 jobId 检查重复提交，同内容幂等返回。不同决定、过期 expectedVersion 返回 409，且作业冻结的基准版本必须匹配。拒绝只存决定，接受只追加一版，用户编辑与系统草案分开。
- [x] 复核沿用 verify 路由。服务端通过 priorJobId 锁定当时版本及 signal，恢复时不得改用更新版本。新取证仅用本轮显式授权。与最后确认的 materialKey 对比，同文返回 `outcome:'unchanged'`，不请求模型。只有材料减少或读取失败且没有新增内容时返回 insufficient，列明缺口，零模型。允许用户补一份新材料，不要求重新上传全部旧材料。
- [x] 综合阶段只把上版个人判断和检查条件作为背景。结果区按原 jobId 并排呈现旧证据与本轮引用，标出新增事实、重列、不可比、缺失和判断变化。旧缺口默认继承，本版不自动清除。检查日期按北京时间的有效日历日保存，列表优先展示已到期记录，不启动作业。
- [x] 重跑目标测试及浏览器脚本，验证切换到另一条观察再回来、拒绝和改后接受、重启查 v1/v2 均正确。提交 `feat(discovery): retain user decisions and review changed evidence`。

### Task 8 · 把值得查的公司送入原有研究流程

**文件**　修改 `W/src/observation-routes.ts`、`U/src/{ObservationWorkspace.jsx,ObservationBrief.jsx,DiscoveryApp.jsx,EquityApp.jsx,discovery-api.js}` 和浏览器脚本。新增 `W/test/observation-handoff.test.ts`。

**接口**　`POST /observations/:id/prefill` 接收 `{jobId,symbol}`，只返回 `{symbol,question,gaps}`。`onPrefill({symbol,question,gaps})` 填入新会话，区别于旧的 `onCompany`。不接受由浏览器拼出的发现上下文。

- [x] 写 `ticker in pasted text`、`cached verified company`、`cache replaced`。断言网页或粘贴中出现 MSFT 不能生成有权限的候选，`assert.equal(response.discoveryContext,undefined)`，预填时 `assert.deepEqual([http,models,poolEdits],[0,0,0])`。
- [x] 运行 `node --import tsx --test packages/web-server/test/observation-handoff.test.ts` 确认尚无预填接口。
- [x] 候选只从已验证发现结果所引的本轮 filing 片段反查。校验 observation、job、原始快照、CIK 与引用归属，支持和反对均可形成待查对象。展示证据日期与覆盖缺口。身份变化或原始证据不可校验时停止。未知主体只显示名称或产业角色。
- [x] 预填时清空旧会话和上下文，显示实际个股研究可能更新资料，等待用户点击。提供回到原线索的入口。需要正式公司观点时，仅将问题带到原「按公司扫描」，由用户明确选股、启动 `/scan`、经 `/handoff` 或确认观点。禁止把观察作业当作 scan 作业。
- [x] 重跑本任务与 `node --import tsx --test packages/web-server/test/discovery-handoff.test.ts packages/web-server/test/discovery-theses.test.ts`，再用浏览器验证不自动研究、旧股票池不变。提交 `feat(equity): prefill company questions from cited observations`。

### Task 9 · 独立验收和真实试用

**文件**　扩充 `W/test/fixtures/observations.ts` 和 `U/scripts/verify-observation-offline.mjs`。新增 `W/test/observation-acceptance.test.ts`、`W/scripts/observation-pilot.ts` 和 `docs/observation-pilot.md`。修改 `README.md`、`.github/workflows/checks.yml`。

**接口**　`observationCases` 导出固定的 `{id,question,notes,expectedDecision,requiredQuote,forbiddenClaims}[]`。离线假模型只能收到用户问题和许可材料，禁止将标准答案放进系统提示。个人试用另用未见题，真实材料不进 Git。

- [x] 先写三组成对材料及一个跨季分叉。① 固定席位赠额 / 同客户超额实收。② 测试分钟实收 / 包年额度闲置。③ 客服集团营收增长 / 明确产品收入增加而服务成本吞掉增量。跨季用证伪、重列、无变化三个分支。断言 `assert.ok(!shownFacts.some(f=>forbiddenClaims.includes(f)))`，存在要求的逐字原文，不存在时只能暂缓。加入材料反序、转载、删关键句、晚一期材料未授权等变体。
- [x] 运行 `node --import tsx --test packages/web-server/test/observation-acceptance.test.ts`。先用故意错误的输出验证检查器能拦截未提供的数字、跨期错引与草稿越权，再接入正确回放。离线结果只证明流程和边界。
- [x] 将 `test:observation-offline` 加到 Node 24 的 CI 任务。临时目录、真实 HTTP 和 SQLite、离线模型与固定网页覆盖 A/B/C。核对桌面和窄屏的引用、键盘访问、刷新、取消与显式恢复，确认原市场、公司扫描、通用和 Ethereum 入口仍可访问。
- [x] 执行下列离线回归。所有命令均需退出码 0，记录跳过项和相对基线的差异。若有既有失败，单列并给最小复现，不把它计入通过。

```sh
npm run typecheck
npm test
npm run ui:build
npm --prefix apps/research-prototype test
npm --prefix apps/research-prototype run test:research-offline
npm --prefix apps/research-prototype run test:history-offline
npm --prefix apps/research-prototype run test:observation-offline
```

- [x] 实现独立对照脚本 `node --import tsx packages/web-server/scripts/observation-pilot.ts --offline`。同一批冻结原文交给单次自我质疑和三角色综合，使用相同模型、版式、材料截止点、引文校验和预算上限。输出随机左右排列的两份简报，答案映射与成本另存到本地独立试用目录。离线测试断言两次输入片段哈希一致、无额外联网、简报不透露左右身份。
- [x] 在 `docs/observation-pilot.md` 准备空白盲测表。仅在用户另行启动试用时用 `--live --input <本机试用材料路径>` 运行模型，绝不自动从个人历史抽题。按规格第 6 节用 5 条新观察，记录愿意继续研究的选择、原因、能否 60 秒讲清、实际用量与耗时。不可用离线脚本代填偏好。
- [x] README 说明直达入口、数据发送范围、备份 `runtime-results/`、真实费用和限制。记录当前是否仅离线验收，提交 `test(discovery): cover the observation lifecycle and pilot protocol`。进行整体验收和独立审查。

## 决策与回退

- 任一越权联网、虚构引文或资料、错误证券身份、重复扣减已完成阶段预算、旧版本被覆盖，暂停交付，先补失败测试。`docs/research-quality-v04.md` 的固定通用题集不计入本功能成绩。
- 建议五次盲测至少四次选择分工结果且无关键错误，才将完整分工作为日常默认。两周内单独记录是否有一次主动补证复访。真实试用与日历等待不阻塞 A/B/C 的离线实现，也不创建后台日程。
- 回退时先隐藏观察入口并关闭新作业准入，保留历史只读及原公司流程。旧二进制不识别 v2，若要降级，停服务后保留升级后目录，再从升级前一致备份恢复到另一目录验证。不得直接改版本号或覆盖新记录。

## 计划自审

规格第 1–3 节的零公司入口和两次回访由 1–3、6–8 覆盖。第 4 节的角色隔离、证据与唯一信号由 4–6 覆盖。第 5 节的成本、权限和恢复由 1–2、4–6、8 覆盖。第 6 节的真实收益由 9 独立记录。五项重点风险均有对应失败场景。勾选框记录本地功能与离线验证进度。尚未部署或开展真人试用。
