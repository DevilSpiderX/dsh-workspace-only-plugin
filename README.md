# dsh-workspace-only-plugin

DeepSeek Harness (dsh) 插件：把**任何沙箱模式**（read-only / workspace-write / danger-full-access / auto）下代理的文件访问限制在会话工作区内，越界访问一律请用户裁决；每个会话还能用 composer 旁的**档位选择框**把越界门禁放宽为「工作区外只读」或「完全放开」。适配 DSH **0.4.x**（已对 **0.4.0-rc.2** 源码逐条核对契约；0.3.x 的回落兼容仍保留——`check-compat.ts` 对 0.3.x 与 0.4.0-rc.2 都能跑通）。

## 功能

- **全局开关**（`Config.enabled`）：开启后，越出工作区的 `read`/`write`/`edit`/`read_image`/`glob`/`grep`/`bash`/`pwsh` 调用都会停下来问用户；关闭则完全不干预。
- **插件页设置入口（T56，DSH 0.4.0-rc.2+）**：「插件 → Workspace Only（仅工作区）→ 设置」也显示同一份设置页（通过 0.4 的 `plugins.bundle.settings` 槽位），与「设置 → Workspace Only」共用同一个 store 和全部操作；只在本插件 bundle 的详情页显示，其他插件页不显示。0.3.x 宿主没有该槽位，仅保留全局设置入口。
- **三键裁决**（`仅此一次 / 总是允许该目录 / 拒绝`）：
  - 越界调用触发时，输入栏被一张**三键卡片接管**——与 dsh 权限提升面板同款形态（警示条 + 工具/目标路径/原因 + 按钮行），`Enter`=仅此一次、`Esc`=拒绝；警示条行尾带**倒计时**（剩余秒数，初值 `Config.dialogTimeoutMs`，单位秒；纯展示，不参与裁决）；**一次调用命中多条路径时按目标逐张询问**——每个目标一张卡、独立裁决（判决归因干净到单个目标）；
  - **总是允许该目录** → 目录写入**会话级**白名单条目（session=授权会话的血缘根主会话 id，仅本会话及其子代理生效、不同主会话互相隔离；持久化到 `<DSH_HOME>/dsh-workspace-only-plugin/sessions/<主会话id>/whitelist.json`，**不进** profile 的 `cordis.patch.yml`），同目录后续直接放行；
  - **拒绝 / 超时**（`Config.dialogTimeoutMs`，默认 120s）→ 拒绝该目标；命令是原子的，**任一目标拒绝/超时则整个调用 fail-closed 拒绝**，全部目标放行才执行；
  - **同一会话的并发询问逐张排队**（子代理并行工具调用就是同会话并发）：一次只出现一张卡片，答完这张才轮到下一张，不会出现「点了不关」（多张卡片挤占同一渲染席位）；排队中的调用若已被新写入的白名单条目覆盖，出队时直接放行（等效批量放行），不再弹卡；
  - **子代理的询问会在「N 个子智能体」下拉旁亮「待审批 N」徽章**（黄点 + 计数，悬停列出各请求的会话与目标路径，点击跳到该子代理——卡片就在它的输入栏），并在**父会话的会话行**上亮「待审批」黄点（平台 pending 投影，任何视图下都可见；结算即消退）——用户在会话列表即可发现「这个主会话有子代理在等确认」。徽章只出现在这些询问的**父会话**（无关会话不显示），应答或 `askDone` 结算后即时递减消退；
  - 无 Web 客户端（卡片未现身）→ 回退通用问题卡片（`ctx.userQuestions`，TUI 等）→ 再回退官方 `approval/request` 弹窗（与旧版行为一致，**依然绕过 `never` 策略**，Full access 会话也弹）；完全没有应答渠道时拒绝（fail closed）。
- **会话档位选择框**（composer 权限选择器旁，与「仅可查看/工作区内修改/完全权限」同款下拉）：三档调节**本血缘（主代理 + 全部子代理）**的门禁强度——**仅工作区内**（越界读写都询问）/ **工作区外只读**（越界读放行、越界写询问）/ **完全放开**（越界读写都放行）。档位的作用域是**会话血缘根**（顶层主代理 id）：记录写进主代理的会话日志（ignorable `plugin:` 记录）+ 进程内权威，跨重启保留、不同主会话之间独立；**主代理窗口与任一子代理窗口读写的是同一份档位**，任一处修改即刻对整个血缘生效（Host 广播 `settings/document-updated`，所有窗口同步刷新，不再有「快照定格、父子各自独立」）。读写口径：`read`/`read_image`/`glob`/`grep` 算读，`write`/`edit` 与 shell（`bash`/`pwsh`，无法静态分辨读写）算写。**敏感文件弹窗与「永不放行」规则在任何档位都生效**。总开关关闭或未打开会话时选择框隐藏。
- **白名单分两处管理**：
  - **设置 → Workspace Only → 总是允许的目录（全局）**：只放全局条目（处处生效），可手动添加/删除；
  - **会话页 → 白名单目录**（与「对话 / 轨迹」并列的视图）：只放**本会话及其子代理**的会话级条目（询问卡片「总是允许该目录」写入的），可添加/删除；
  - 「最近询问的目录」一键加白写入**全局**（上限 20 条，仅展示用）。
- **Windows 路径扫描**：shell 命令里的盘符（`C:\...`、`C:/...`）、UNC（`\\server\share`）、反斜杠逃逸（`..\`）与 POSIX 形态同等对待；路径包含判定对 Windows 形态使用 `path.win32` 语义（大小写不敏感）。**MSYS/Git Bash 盘符写法**（`/c/Code`、`/cygdrive/c/Code`）与盘符写法互认（T41）：白名单 / deny 规则里写 `C:\Code`、命令里传 `/c/Code/x` 照样命中（此前两者的词法语义不同、白名单永不生效，每次都弹卡片）；判定只在**一侧是盘符/UNC 形态**（或 Windows 宿主上的 `/wo-allow` 输入、目录推导、临时目录豁免、realpath 复核）时归一，POSIX 主机上的 `/c/Code` 仍是根下的 `c` 目录——**多字母一级段（`/etc`、`/usr`）永不映射为盘符**。
- 零 node_modules 补丁：开关/白名单走插件 Config（DSH 0.2 配置通道），不再需要 0.1 时代 apiproxy 白名单补丁；`workspace-write` 预设改名 "Write Only" 改为可选项（默认关闭，与 auto 插件零冲突）。

## 安装

DSH 自带完整插件安装器（依赖安装、`dsh.bundle` 校验、版本兼容预检，不兼容会拒装并回滚），任选一条路径：

**方式一：web GUI 安装**

1. 打开 dsh web 的「插件」页；
2. 「包名或地址」填 `github:devilspiderx/dsh-workspace-only-plugin#main`，点「安装」；
3. 完成后重启 dsh web（提示「已安装，下次启动后加载」），再打开 Workspace Only 开关。

**方式二：一行 CLI**

```sh
dsh plugin --profile web add "github:devilspiderx/dsh-workspace-only-plugin#main"
```

然后重启 dsh web（`--profile` 换成你的 profile 名）。

> `github:` 直连不走安装源，机器需能直接访问 GitHub。访问不了时可下载 `.tgz` 后填绝对路径安装；插件若发布到 npm 后也可直接填包名。

**升级 dsh 后**请跑一次自检：`node scripts/check-compat.ts`（探测审批词汇、pre-execute 词汇、插件记录通道、问答通道、volatile 配置、client 模块表、工作区根语义、模型目录端点等契约，漂移会打印差异报告）。核对尚未安装的 dsh（源码 checkout 的 pack 产物、profile 快照）时加 `--root <node_modules 目录>`——它优先级最高：`node scripts/check-compat.ts --root tmp\compat\profiles\probe\node_modules`。

> **兼容声明（T55）**：`package.json` 的 `peerDependencies` 声明宿主契约。`@deepseek-ai/dsh-*` 范围为 `>=0.3.0-rc.1 <0.5.0-0`；没有 `engines.dsh` 时，DSH 的插件兼容检查会逐个用 semver（`includePrerelease: true`）匹配它们。`@deepseek-ai/cordis`（`>=4.2.0 <5.0.0`）与 `@deepseek-ai/schemastery`（`>=3.20.0 <4.0.0`）只供包管理器/类型解析，不参与 DSH 版本检查。本次 `devDependencies` 对齐 **0.4.0-rc.2** / cordis 4.3.0 / schemastery 3.21.0；0.2.2-rc.x 不在声明支持范围内（0.3.0-rc.1 起插件已依赖 `@deepseek-ai/dsh-session-store`）。API 级漂移仍由 `scripts/check-compat.ts` 探测。

## 配置

配置住在插件的 dsh Config 里（0.2 起的插件配置通道，0.3 同构；持久化在当前 profile 的 `cordis.patch.yml` → `config`），设置卡片与插件共享同一份实时值：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 门禁总开关（运行时可写，`.volatile()`） |
| `always` | `[]` | 总是允许的目录白名单（运行时可写，`.volatile()`）：**只存全局条目**（字符串，设置页管理，处处生效）。**会话级条目 T25 起不存这里**——持久化到 `<DSH_HOME>/dsh-workspace-only-plugin/sessions/<主会话id>/whitelist.json`（会话页「白名单目录」管理，仅本会话及其子代理生效），启动时会把残留的 `{session, dir}` 条目自动迁往该文件；schema 仍接受 `{session, dir}` 形状（迁移失败的残留继续生效并重试迁移）。`{root, dir}` 条目=旧项目级（T9 遗留，**软忽略**：不匹配不显示，仅为不炸配置加载而保留接受） |
| `sensitivePatterns` | `["*.env","*.env.*","*.pem","*.key","*.p12","*.pfx","id_rsa*","id_ed25519*"]` | 敏感文件 basename glob：**工作区内也弹三键** |
| `sensitiveAllowPatterns` | `["*.env.example","*.env.sample","*.env.template","*.env.defaults"]` | 敏感豁免（优先于 `sensitivePatterns`，如 `.env.example` 不弹） |
| `sensitiveAlways` | `[]` | "总是允许此类文件"持久化的 pattern（运行时可写，`.volatile()`；与目录白名单**正交**，"总是允许该目录"不会放行敏感文件） |
| `deny` | `[]` | **永不放行**规则：以 `/` 或 `\` 结尾按目录前缀、否则按 glob 全路径匹配（运行时可写，`.volatile()`）；命中直接拒绝、不弹窗、**优先级最高** |
| `renamePresetLabel` | `false` | 把 `workspace-write` 预设显示名改为 "Write Only"；开启后与 `@nanmicoder/dsh-auto-mode` 的标签匹配可能冲突 |
| `dialogTimeoutMs` | `120000` | 三键问题的等待上限，超时按拒绝处理 |
| `fastDenyMs` | `0` | 非交互快速 fail-closed 预算（毫秒）：`>0` 时无应答渠道（无 UI）的调用在该预算内直接拒绝、不走系统弹窗兜底；`0` 保持完整回退链 |
| `scanAllTools` | `false` | 全量保守扫描（opt-in）：白名单 8 工具之外的工具也按参数里的路径形状判定（可能对含路径样文本的参数误报） |
| `scanIgnoreTools` | `[]` | 保守扫描的工具豁免名单（误报逃生舱） |
| `realpathCheck` | `false` | realpath 复核（opt-in，T11）：对词法判「工作区内」的路径做一次 `fs.realpath` 复核，工作区内符号链接指向区外时改判越界、照走三键；每条目一次同步 fs 调用（性能代价），解析失败按越界询问（fail-closed） |
| `learnFromDecisions` | `true` | 无感学习层总开关（T33）：从既有三键判决按形态签名自动归纳豁免，无任何新 UI；详见「无感学习层」 |
| `learnThreshold` | `3` | 学习层自动豁免的放行阈值（且用户拒绝必须为 0；任何一次用户拒绝立即回撤豁免） |
| `learnRetentionDays` | `90` | 学习事件（`learn.sqlite3` 的 `hit_events`）保留天数，超期自动压实 |
| `autoApproveFromHistory` | `true` | **自动审批总闸**（T40）：学习成熟后自动通过、不弹窗（L1 形态豁免 + L2 意图自动通过都受它控）；关闭后**照常学习**、只是每次都会询问，重新打开后积累的数据立即生效；详见「审批意图学习与自动通过」 |
| `autoApproveThreshold` | `0.95` | L2 自动通过的合成置信阈值（0.5–1；Beta 平滑放行率按层加权合成） |
| `autoApproveMinSamples` | `5` | L2 自动通过的最少样本数（精确特征 + 组先验合计；低于此值一律弹窗） |
| `autoApproveSensitive` | `false` | 敏感文件也允许 L2 自动通过（默认关：敏感文件永远弹窗，开启后用户自担） |
| `llmAssist` | `true` | 用大模型自动整理学习数据（归纳命令/目录分组规律提高学习准确率）；可在设置页关闭 |
| `llmModel` | `"auto"` | **插件用模型**（插件级通用模型，设置页独立区块）：`"auto"`=跟随用户当前使用的模型；或 `"<provider>::<model>"` 指定（设置页下拉列出 dsh 模型目录）。插件内**所有**需要大模型的功能（LLM 整理 + 超时后的二次复核）都读这一份配置，不存在第二份 |
| `llmReasoningEffort` | `"default"` | 插件用模型的推理等级（`default` 或模型支持的档位名） |
| `llmSecondOpinion` | `false` | **超时后的二次审批**（T48，设置页开关）：三键审批因**超时**被拒时允许 agent 调用 `workspace_only_second_opinion` 请插件用模型复核一次（复用 `llmModel`/`llmReasoningEffort`，不新增模型配置）；通过 = 一次性放行令牌（同调用 5 分钟内放行一次）。用户明确拒绝、敏感文件永不进入复核；关闭时该工具对 agent 完全不可见、直接调用也零 LLM 请求、零写库 |

手动编辑示例（profile 的 `cordis.patch.yml` 追加）：

```yaml
- id: workspace-only
  config:
    enabled: true
    always:
      - C:\data\shared\          # 全局条目（字符串）：处处生效
```

> 会话级条目**不在** `always` 里维护：它住在 `<DSH_HOME>/dsh-workspace-only-plugin/sessions/<主会话id>/whitelist.json`（见下节）；手写进 `always` 的 `{session, dir}` 条目会在下次启动时被自动迁往该文件。

注意：patch 的 override 语义是**整体替换** `config`，写 override 时带上需要的全部字段。

### 会话级白名单文件（不占配置字段）

会话级白名单（询问卡片「总是允许该目录」、会话页「白名单目录」写入的条目）按主会话隔离存放在：

```
<DSH_HOME>/dsh-workspace-only-plugin/sessions/<主会话id>/whitelist.json
{ "version": 1, "dirs": ["C:\\data\\project-cache\\"] }
```

- `<主会话id>` 是授权会话的**血缘根**（T20 语义不变）：主会话及其所有子代理/fork 共享同一个文件，不同主会话互相隔离；`DSH_HOME` / `DSH_AGENTS_HOME` 与内置默认白名单同源解析（非空白环境变量优先，否则 `~/.dsh` / `~/.agents`）；
- 条目与配置彻底解耦：写/删会话级条目不再触碰 `cordis.patch.yml`，profile 的配置 override 整体替换也冲不掉它们；
- 读取**实时**生效（每次判定读文件），手工编辑立即可见；文件缺失/损坏按**空列表**处理（fail-closed：只会多问、不会少问）；
- 同一会话的并发写入串行化（不会互相覆盖）；文件写失败时该次授权回退「仅此一次」并在日志告警；
- **升级迁移**：启动时发现 Config `always` 里残留的 `{session, dir}` 条目会自动搬进对应文件并在成功后从 Config 移除（按会话分组提交，某组失败只留该组、下次启动重试，期间条目照常生效）；
- **孤儿目录清理（T31）**：会话被**删除**后（转录物理移除，含 `@michengai/dsh-archive-manager` 等第三方删除工具），对应 `sessions/<主会话id>/` 目录会自动清掉——插件启动时清一次，之后每 24 小时一轮。**归档不清**（归档只是标记、会话记录仍在，恢复回来白名单还在）；判定依据是 `sessionQuery.listSessions()` 的已知会话 id 集合（全部 `id` ∪ 全部 `parentSession` 值，覆盖一切血缘根 key）。清理方向 fail-safe：会话列表取不到/失败整轮跳过、孤儿目录一小时宽限期内保留（兜刚写入的新条目）、单项删除失败跳过该项——**宁可留垃圾，绝不误删**；误删的后果也只是门禁多问几次。

### 内置默认白名单（不占配置字段）

除配置里的 `always` 外，还有以下**内置默认**免询问规则，都从实时环境解析、绝不持久化。

#### 全局可读写白名单

1. **DSH 运行时目录**：`<DSH_HOME>/dsh-runtimes/dsh-primary-runtime` 目录树始终按全局条目放行（等效设置页条目，处处生效）。
   - 该目录就是 Desktop 把随附 Python/Node/pnpm 分发包安装进去的目标根（宿主 `desktop-host` 的 `root: join(resolveDshHome(), 'dsh-runtimes', 'dsh-primary-runtime')`）。
2. **用户 skill 根**：
   - `<DSH_HOME>/skills`（默认 `~/.dsh/skills`，来源 `user-dsh`）。DSH 的 skill 发现会跳过其 `.system` 子目录，但目录级白名单无法单独排除它。
   - `<DSH_AGENTS_HOME>`（默认 `~/.agents`；来源共享 agent 配置根，包含 `skills/` 与 `AGENTS.md`）。`$DSH_AGENTS_HOME` 非空白时优先，空白按未设置处理，`~`/`~/`/`~\` 拼写展开后解析为绝对路径。
   - 这两个是 DSH 的**用户级** skill 根，文件可能被用户要求 agent 直接编辑，所以按全局可写放行。`~/.claude/skills`、`~/.codex/skills` 等不是 DSH 原生 skill 根；DSH 不会仅因它们存在就发现 skill（只有配置进 `customSkillDirs` 才按下面的只读资源处理）。
3. **内置 office-kit 插件的会话输出目录（仅当前血缘根）**：只自动放行当前会话血缘根自己的 `<DSH_HOME>/office-kit/outputs/session-<sha256(根会话 ID) 前 24 位小写 hex>` 目录树。
   - 目录形状对齐宿主 `@deepseek-ai/dsh-office-kit` 的 `ownerDirectory(owner)`；`owner` 是调用者子代理树的**根 Session ID**（`tool-document` 的 `outputOwner()`），同主会话的子代理共享该目录。
   - office-kit 的默认 `outputDirectory` 是 `dshHomePath('office-kit', 'outputs')`（`packages/document/office-kit/src/index.ts`）。其它会话的目录、`outputs/` 与 `office-kit/` 根本身都不会被这条规则放行；要跨会话读取仍需询问。若 DSH 改了哈希/布局或用户改了 `outputDirectory`，算出的目录匹配不上，门禁继续询问（fail-closed）；`scripts/check-compat.ts` 对 owner 目录命名契约有探测。

home 解析逐条对齐宿主 `@deepseek-ai/dsh-home-paths` 的 `resolveDshHome()` / `resolveAgentsHome()`：`$DSH_HOME`、`$DSH_AGENTS_HOME` **非空白**时优先（空白按未设置处理），`~`/`~/`/`~\` 拼写展开，结果解析为绝对路径；分别回退 `~/.dsh`、`~/.agents`。条目在**每次判定时**从环境与会话身份解析，不写死绝对路径、不持久化进 `cordis.patch.yml`，换机器/换用户自动适配（`check-compat.ts` probe 12 盯住 home 解析契约的漂移）；

#### 只读内置资源

以下路径不是“全局 always 条目”，只对读取类工具生效；写入、编辑、shell 仍按原规则询问（shell 在 `toolAccessKind` 里一律算写）：

- **附件存储 `<DSH_HOME>/attachments/v1`**：内置 `dsh-attachment-local` 的持久附件根。模型会在文件句柄里收到该根下的只读保存路径，并被告知用文件工具读取（通用文件在 `files/`，图片/CUA 截图对象在 `objects/`）；`read`、`read_image` 对这里免询问。**`glob`/`grep` 对附件仍不放行**：附件是全局内容寻址、不按会话分目录，避免任一会话枚举全部附件。
- **当前可用 skill 的本地 `resourceBase` 目录**：从 `ctx.skills.list({scope: agent, cwd})` 取 `resourceBase.kind === "directory"` 且没有 `host`（本地）的路径。覆盖 `dsh-doc` 的 references、用户/项目/custom skill、`DSH_BUNDLED_SKILL_DIR`、connector 下载的子指南等（它们都由 skill 正文指引模型按相对路径用文件工具读取）。`read`、`read_image`、`glob`、`grep` 免询问；skills 服务缺席、查询失败或 agent 缺失时为空列表（fail-closed 回到询问）。

只读资源不进入 `alwaysAllows`、全局展示快照或批量放行语义；deny 规则与敏感文件检查在更早的位置，不受它们影响。

- 设置页「默认白名单（内置）」分组只读展示**全局**内置条目的本机解析结果（runtime、`$DSH_HOME/skills`、`$DSH_AGENTS_HOME`），不可移除（要收紧请用 deny 规则，它优先级更高）；office-kit 的按会话目录与只读资源不进入这份全局展示快照；
- 只放行**越界维度**：deny 规则仍优先压过它；敏感文件（`sensitivePatterns`）照旧弹三键，与目录白名单正交的语义不变。

## 无感学习层（learn.sqlite3）

**误判治理 + 自主学习**（T32/T33）：shell 命令文本先经语法分析层（`shell-syntax.ts`：引号/注释/重定向/模式参数位的角色标注）切词——正则字面量（`/^\//`、`/^\d+$/`）、注释碎片（`//`、`/*`）、grep/sed/awk 模式参数位按**语法事实**豁免，不再被误判为根目录路径；无法识别的结构一律回落保守词法判定（fail-closed）。硬路径特征（盘符、UNC、`//server/share`、`~/`、`..`）在任何形态下永不豁免。

**T53（规则集 `t48`）**：扫描器按命令语义/参数位区分路径候选与文本——`-replace`/`-split`/`-match` 等运算符右值、字符串方法实参、`Write-Output` 与 `git commit -m` 消息、搜索/模式参数不再当路径（`pattern` 实参不再产生 `outside-pattern`，只扫搜索 `path`）；`docker run/create/exec` 镜像之后的容器路径、`adb shell/exec-out` 与 `adb pull/push` 的设备侧路径不按宿主路径判定，但 `-v`/`--mount` 宿主来源与 `adb push` 宿主文件照常扫描；`python -c`/`node -e` 只取文件 API/明确路径字面量，PDF 操作符 `/Image`、`/XObject` 与过度转义测试串不算路径。顶层字面量 `cd`/`Set-Location` 会更新相对路径基准，同一命令内的简单 PowerShell 字面量变量会展开（未知/动态/重赋值变量保持保守）。`\\src\\test\\` 等多段成对反斜杠归 `regex-escape`，真实 UNC 仍拦。

**T54（规则集 `t49`）**：内嵌路径扫描不再把裸词后的词法空白并入路径——`(Join-Path C:\work\project '.tmp')`、`$root='C:\work\项目\思明大队服务器'; Test-Path (Join-Path $root '.tmp')` 这类写法此前捕成 `C:\work\project ` / `…\思明大队服务器 `，尾随空格让工作区内路径误判为越界（中文目录同样受影响的根因是空格，不是中文被丢弃）。起始分隔符为引号时仍保留尾随空白（POSIX 下可能是真实文件名）；`0008_reset_derived_learning` 清空旧规则集 t48 归纳的派生学习。

学习层从**既有三键判决**自动归纳（不新增任何按钮/选项）：

- 每次 ask 的命中按**形态签名**（五段 `工具|命令|角色|形态|引号`，判别维度全保留、绝不泛化到裸 token；命令段是路径词所属命令的归一名，空串=不可知）记账进 `<DSH_HOME>/dsh-workspace-only-plugin/learn.sqlite3`（`node:sqlite` + Drizzle ORM）；
- 某签名累计放行 ≥ `learnThreshold` 且**用户拒绝为 0** → 自动豁免（不再触发 outside 询问）；**任何一次用户拒绝立即回撤豁免**，门禁重新收紧；
- **负样本只认用户 deny**：`user-denied`/`user-rejected` 是用户对形态的判断；超时/无应答/取消（`timeout`/`no-channel`/`cancelled`）是 fail-closed 噪声，只计观察、不回撤、不污染学习；
- 学习只压掉误报形态的 outside 询问：deny 规则、敏感文件判定、白名单语义一律不受影响；
- fail-safe：`learn.sqlite3` 损坏或 `node:sqlite` 不可用 = 学习层整体停用（回到保守询问），门禁的 fail-closed 正确性从不依赖学习层；`learnFromDecisions: false` 一键停学；
- 管理面：Remote `learnedFeatures`/`removeLearnedFeature`/`searchLearned`（模糊搜索 token/命令/签名，调试误判）。

### 审批意图学习与自动通过（L2，T39）

形态签名（L1）只治「路径形状误报」；L2 学的是**审批意图**——「这类调用用户总是批」，特征是**工具 | 命令名 | 目录**的分层组合（不看形态），意图层直接闭环：

- **分层特征键**：K1=`工具|命令名|目录`、K2=`工具|命令名`、K3=`工具|目录`、K4=`工具` 四层各记样本/放行/拒绝计数（`learned_policies` 表），越精确的层权重越高（0.4/0.3/0.2/0.1）；
- **置信**：每层 Beta 平滑放行率 `(放行+1)/(样本+2)` 按权重合成，≥ `autoApproveThreshold`（默认 0.95）且总样本 ≥ `autoApproveMinSamples`（默认 5）才触发自动通过；四层同步放行约 19 次过 0.95 置信，`autoApproveMinSamples` 是下限闸门；
- **自动通过三条件**：合成置信够 ∧ 样本够 ∧ **零用户拒绝** ∧ 非敏感（`autoApproveSensitive: false` 时敏感文件永远弹窗）。命中的调用不弹窗直接放行，`approval_events` 记 `verdict: "auto-approved"`（通道 `auto`）；
- **负样本只认用户 deny**（`user-denied`/`user-rejected`，与 L1 同口径）：精确特征（K1）被拒过一次即**永久**不再自动通过（active 撤销）；宽层（K2–K4）的拒绝不牵连整层、只稀释该层置信——否则一次拒绝会让全部同工具命令永不自动通过；超时/无应答不算拒绝；
- **auto-approved 不回流训练**：自动通过的调用不进任何学习样本（L1/L2 都不吃自己的产出），杜绝自我强化；真弹窗判决才是训练数据；
- **安全红线不变**：deny 规则最先、敏感判定与白名单语义不受影响、失败方向 fail-closed（学习层不可用/不确定一律弹窗）。

### 学习数据管理与 LLM 整理（设置页，T39）

设置 → Workspace Only 的「学习与自动整理」面板：

- **用大模型自动整理学习数据**（`llmAssist`，可关闭）：把审批事件里的工具/命令名/目录/判决样本交给所选模型归纳**分组规律**（如 `docker` 命令族、某目录下的脚本族），落成组规则（`llm_group_rules`）为 L2 提供组先验——新特征只要落进已知分组就带着组的样本量起步，学习收敛快得多；
- **模型取自上方「插件用模型」**（`llmModel` / `llmReasoningEffort`）：T49 起模型配置是设置页里一个**独立区块**（插件级通用模型），不再是本面板的一项；本面板与超时二次复核共用这一份配置，详见「插件用模型」小节；
- **LLM 只整理、不裁决**：模型输出只取「哪些调用属于一组」的**分组匹配规则**（工具 + 命令 glob + 目录 glob），数字与裁决字段一律无视、组计数由服务端从真实样本实算——LLM 无法通过虚报数字抬高置信；产物同样过方向锁与 deny 传染（组内有拒绝则整组否决自动通过）；每次整理落 `llm_tidy_runs` 审计（模型、prompt 摘要、结果、应用条数），失败弃用不阻塞门禁；
- **产物质量闸门**（T45）：模型输出逐组校验——`dir` 是**安全关键维度**，纯通配/空串的组一律丢弃（否则「某目录被放过」会被外推成「任何目录都能放过」，K1 退化成 K2）；`tool` 同样不许纯通配；零样本组（匹配不到任何 K1 精确样本，说明模型编了个不存在的意图）不进库；本轮没再产出的旧组按僵尸规则清理；`directory` 投影先过 `looksLikeDir`，扫描器误报的模式串（`\target\`、`/fire/|"/law/…`）不进 prompt；命令名与 L2 的 K1 **同源**（审批事件在弹窗那一刻就落 `command_name`，历史行为空时回落到收紧的首词推断，猜不出来即空串）；上次整理时刻从 `llm_tidy_runs` 恢复，进程重启后不会立刻白跑一轮；
- **组规则可见面**（T45）：设置页列出全部组规则（`工具 | 命令 | 目录` + 样本/放行/拒绝计数），可疑的直接删除（Remote `llmGroupRules` / `removeLlmGroupRule(id)`）；此前这层产物完全不可见，只能去翻 `learn.sqlite3`；
- **用户删除即持久屏蔽（T57）**：删掉的组规则写进 `llm_group_rule_tombstones`（按 matcher 唯一；迁移 `0009_group_rule_tombstones`）；整理时同 matcher 或与它共享真实 K1 样本的组一律跳过、不落库，结果 `detail` 报告 `suppressed N groups`；prompt 另附最近被删组作禁止清单（只是引导，以服务端过滤为准）；系统僵尸清理仍只做纯删除、不写屏蔽，将来可被重新归纳；删除后 `learnService.reload()`，当前进程的 L2 组先验缓存立即生效。屏蔽只减少组先验，不放宽也不改变 deny/敏感/白名单；同一批样本仍可能凭 K1 精确统计达到自动通过；
- **已删除的组规则二级页面与恢复（T57）**：设置主页「整理产物」只多一个「已删除的组规则（N）」入口，列表收进设置分区内部切换出的二级页面（`WorkspaceOnlyDeletedGroups`，有「返回设置」，不是弹窗/新导航项/独立路由，刷新后回设置主页），独立设置分区与插件详情页 Settings tab 两个入口共用。每条显示 `工具 | 命令 | 目录` 与删除时间，可点「恢复」：解除该条屏蔽并按**当前真实 K1 样本**实算计数、立即重建组规则（无匹配样本时只解除屏蔽并如实提示；已有同 matcher 行不重复插入、不改其计数）。Remote `llmGroupRuleTombstones()` / `restoreLlmGroupRule(id)`；升级前已删的组没有记录可追溯，需再删一次才受保护；
- **自动整理时机**：新审批事件 ≥ 20 条或距上次整理 ≥ 24 小时自动触发（异步防抖），也可「立即整理」手动触发；上次整理时刻取自 `llm_tidy_runs` 审计表，重启不会归零重跑；
- **结果文案**：面板只显示可读中文（`整理完成：写入 N 组` / `整理完成：暂无审批样本` / `已跳过：大模型整理开关关闭` / `失败：没有可用模型` / `整理失败：<原因>`），宿主的原始状态词不出现在界面上；切换开关或模型会清掉上一次的结果快照（旧文案是**上一次执行时**的状态，留着会与当前设置矛盾）；
- **库就绪**：整理服务拿的是学习库的**取值函数**（不是装配时的对象快照）+ `ready` 信号——`learn.sqlite3` 是异步打开的，等就绪再读；库真的打不开时结果文案会带具体原因（`db unavailable: migration failed: …` / `sqlite open failed: …`），不再是笼统的 `db unavailable`；
- **重置学习数据**：二次确认后清空全部学习数据（命中事件、形态豁免、意图策略、组规则、已删除组规则的屏蔽记录、审批事件）重新开始学习；等库就绪再执行，按钮会如实回报「已重置 / 重置失败」；
- **隐私提示**：整理时只把工具名、命令名、目标目录、判决发往所选模型，不含参数与文件内容。

### 审批事件记录（learn.sqlite3）

**每次弹窗都记录**（`approval_events` 表），不论最终通过、拒绝还是超时——供事后分析误报与审批行为：时间、工具、命令全文、命令名（`command_name`，与 L2 的 K1 同源）、目标目录、触发原因、命中目标列表、判决（含 deny 细分原因）、通道、裁决耗时、会话 id。批量放行（白名单覆盖、没弹窗）不记录；L2 自动通过的调用记 `verdict: "auto-approved"`（通道 `auto`），只作审计、不进学习样本。Remote `searchApprovals` 支持按工具/命令/目录/原因/判决模糊搜索；事件随 `learnRetentionDays` 定期压实。

**T47 起一行自证误判**：`0005_approval_diagnostics` 给每行补 12 个诊断列——`token`（当真为路径的那个词）、`shape_sig`（五段形态签名）、`hit_reason`（`outside`/`sensitive`）、`hit_rule`（判定分支：`outside-absolute`/`outside-escape`/`outside-home`/`outside-relative`/`outside-symlink`/`outside-pattern`/`outside-generic`/`sensitive-name`）、`scan_source`（`ast`/`lexical`/`tool-arg`/`search-pattern`/`generic`）、`gate_layers`（十道判定的快照）、`tool_args`（脱敏留痕的入参）、`root`（会话工作目录）、`dialect`（`pwsh`/`bash`）、`env_snapshot`（插件版本/schema 版本/规则集/node/平台/语法源）、`deny_cause`、`code`。定位误判不必再翻会话日志、不必 join 别的表、也不必复现：`node scripts/explain-approval.ts --db <learn.sqlite3> --last [--match <text>]`（或 `--id <uuid>`）用**当前**扫描器重放该行的 `tool_args`/`root`/`dialect`，对照记录值给出 `expected`（`allow`/`ask`）与 `misjudged`，并说明原因；`--format json` 可直接喂脚本（脚本直读 `src/`，在仓库工作区内运行，与其它 `scripts/verify-*.ts` 同一约定；只读打开库、不跑迁移、不写库）。`hit_rule` 要配合 `env_snapshot.ruleset`（即 `SCANNER_RULESET`，判定语义一改就 bump）才能分清「当时为什么这么判」与「现在还是不是这样判」。

schema 演进走 **Flyway 式版本化迁移**（`migrations/` 目录的 up/down SQL 成对文件 + `_migrations` 历史表，启动时自动应用）：结构变更留痕可回查，破坏性变更直接写在迁移里（数据可丢弃、不做兼容迁移）。当前表：`hit_events`（形态命中）、`learned_exemptions`（L1 形态豁免）、`approval_events`（审批事件）、`learned_policies`（L2 意图策略，四层特征键）、`llm_group_rules`（LLM 整理产出的组规则）、`llm_group_rule_tombstones`（T57 用户主动删除的组规则屏蔽记录）、`llm_tidy_runs`（LLM 整理审计）、`second_opinion_events`（T48 二次审批审计，见下一节）。`0004_tidy_command_name` 是**破坏性迁移**：给 `approval_events` 加 `command_name`，并 DROP 重建 `llm_group_rules` 清掉 T45 之前的 19 条垃圾组（历史可在 `llm_tidy_runs.output_json` 追溯）。

`0005_approval_diagnostics` 是**纯加列**迁移（12 个可空诊断列 + 2 个索引），down 把列全部 DROP 回去——老库升级后历史行读到的诊断列是空串（`row.X ?? ""`），据此可区分「T47 之前记的」与「T47 之后记的」。

`0006_second_opinion` 是**纯建表**迁移（`second_opinion_events` + 3 个索引），down 直接 DROP 该表。它只存审计副本（提示词与模型返回），撤销不影响门禁语义——没有它时二次审批照常工作，只是失去事后定位能力。

`0009_group_rule_tombstones` 是**纯建表**迁移（`llm_group_rule_tombstones`：`id` / `matcher`（唯一）/ `deleted_at` + `deleted_at` 索引），down 直接 DROP 该表。它只记录用户主动删除过的组 matcher，不参与门禁判定；升级前的历史删除没有记录，故不迁移旧数据。`resetLearnData` 会清空它，`learnRetentionDays` 压实与 `0007`/`0008` 这类派生清理迁移都不清它。

`0007_reset_derived_learning` / `0008_reset_derived_learning` 分别清空规则集 `t48` / `t49` 切换前的 `learned_exemptions` / `learned_policies` / `llm_group_rules`（审计表 `approval_events` / `hit_events` / `llm_tidy_runs` / `second_opinion_events` 保留，不改 verdict）；down 为 no-op，被清空的派生学习无法恢复。LLM 整理只使用当前 `ruleset` 的审批样本，且组规则 `dir` 拒绝文件系统根；L2 自动通过也拒绝根目录/非绝对/含模式字符的 `dir`（`isPlausiblePolicyDir`）。

## deny 原因与 agent 感知（T33）

门禁拒绝工具调用时，`reason` 文案与结构化 `info.code`（`workspace-only/<cause>`）按**稳定词汇**区分「用户意志」与「超时/无应答」——使用者的 agent 可据此决定是否重试：

| denyCause | `info.code` | 触发 | agent 语义 |
|---|---|---|---|
| `user-denied` | `workspace-only/user-denied` | 面板/问答点击「拒绝」（文案 `the user denied this call`） | 用户意志，**勿重试** |
| `user-rejected` | `workspace-only/user-rejected` | 官方系统对话框拒绝/取消（`the user rejected this call`） | 用户意志，**勿重试** |
| `timeout` | `workspace-only/timeout` | 对话框/问答超时无人应答（`approval timed out (fail-closed) …`） | **可重试**，先提醒用户 |
| `no-channel` | `workspace-only/no-approval-channel` | 无应答通道快速拒绝（T6 fastDeny） | 可重试，先开通道 |
| `cancelled` | `workspace-only/cancelled` | 调用方在排队/执行前取消 | 调用方自己取消 |
| （规则） | `workspace-only/deny-rule` | 命中 `deny` 规则 | 规则拒绝，勿重试 |
| （环境） | `workspace-only/no-agent` | 调用无 agent 上下文 | 环境问题 |

> 词汇是 agent 契约（AGENTS.md「deny 原因词汇与 `info.code` 是 agent 契约」条目）：改文案必须同步 `code` 与文档。超时类 deny **永远 fail-closed**（照拒），细分只影响 agent 的后续行为与学习层的负样本口径。

## 插件用模型（插件级通用模型，T49）

设置 → Workspace Only 里有一个**独立区块**「插件用模型」（`Config.llmModel` + `Config.llmReasoningEffort`）。它是**插件级通用模型**：插件内所有需要大模型的功能都读这一份配置——

| 功能 | 用的模型 |
|---|---|
| LLM 整理学习数据（`llmAssist`） | 插件用模型 |
| 超时后的大模型二次审批（`llmSecondOpinion`，T48） | 插件用模型 |

要点：

- **只有一份**：不存在"整理专用的另一套模型配置"。新增任何需要大模型的功能都必须读 `llmModel`，不得新增第二份模型字段；
- **`"auto"` = 跟随当前模型**（dsh 当前选中的模型，经 `agentDefaultModel.currentSelection()`）；也可下拉指定（列出 dsh 模型目录的全部模型，按 provider 分组）与推理等级（`llmReasoningEffort`，切换模型时回到 `default`）；
- **T49 的搬迁不改字段名**：模型配置从「学习与自动整理」面板里**移出来**独立成区块，显示名从「整理用模型」改为「插件用模型」，但字段名仍是 `llmModel` / `llmReasoningEffort`、类型与默认值（`"auto"` / `"default"`）不变，写回仍走 `settings.mutate`。因此**升级不丢已选模型**：老配置里的 `llmModel: "provider::model"` 原样继续生效，无需迁移、无需回退读取；
- 为什么不做字段改名：改名字会让老配置里的值变成孤儿键，必须写迁移 + 回退兜底才能不丢；需求只要求「位置 + 显示名」，保持字段名是零迁移、零丢失的做法（显示名与字段名分离本来就是本仓库的既有做法）。

## 超时拒绝后的大模型二次审批（T48）

三键审批**因超时被拒**（`info.code = workspace-only/timeout`，即没人应答，不是用户表态）时，agent 可以调用工具 `workspace_only_second_opinion` 请**插件用模型**复核**这一次**调用。开关在「设置 → Workspace Only → 学习与自动整理 → 超时后由大模型复核」（`Config.llmSecondOpinion`，默认**关闭**）。

| 维度 | 行为 |
|---|---|
| 触发条件 | 只有 `denyCause = timeout` 且本次调用**不含敏感目标**的拒绝会被登记；`user-denied` / `user-rejected` 永不登记，且会**清除**同指纹的旧超时登记 |
| 模型 | 直接复用「插件用模型」（`llmModel` / `llmReasoningEffort`，`auto` = 跟随当前模型），**不新增模型配置** |
| 通过 | 发放**一次性放行令牌**（绑「会话血缘根 + 工具名 + 参数指纹」，5 分钟过期）：agent 原样重试该调用时门禁直接放行一次，语义严格等于卡片上的「仅此一次」。不写白名单、不写 pattern、不进学习样本 |
| 不通过 | 模型 `reject` / 输出不可解析 / 调用异常 / 无可用模型，一律按不通过返回（fail-closed） |
| 敏感文件 | **永不**交给模型代答：工具返回 `status: "sensitive"`，不发起 LLM 请求 |
| 开关关闭 | 工具**不出现在 agent 可见的工具列表**（0.3.0-rc.1 移除了注册期 `when`，改由装配层按开关**动态注册/撤销**），且内部直接调用也立即返回：**零 LLM 请求、零 sqlite 写入** |

**审计表 `second_opinion_events`（`0006_second_opinion`）**：每次调用一行，供开发者定位误判——`at`（调用时间）、`session_id`/`root_id`（会话与血缘根）、`tool`/`tool_args`（被审批的操作与参数，内容类键已脱敏）、`deny_cause`/`deny_code`/`reason`（原始拒绝原因）、`sensitive`、`switch_on`（开关状态）、`status`（`disabled`/`no-timeout`/`args-mismatch`/`sensitive`/`no-model`/`invalid-output`/`llm-error`/`approved`/`rejected`）、`verdict`/`reasoning`（模型判定与理由）、`model`、`prompt_system`/`prompt_user`（提交给 LLM 的审批内容）、`prompt_digest`、`output`（模型原始返回）、`token_id`（通过时发放的令牌）、`ms`（耗时）、`error`（异常）。该表是**审计**：不随「重置学习数据」清空，只随 `learnRetentionDays` 压实；`verdict` 为 `llm-approved` 的审批事件（模型代批的放行）**不进学习样本**，也**不进 LLM 整理样本**。Remote `secondOpinionEvents(limit)` 可查最近若干行。

验证（不依赖宿主）：

```sh
node scripts/verify-second-opinion.ts   # 42 项：迁移 up/down、开关关闭零副作用、用户拒绝、令牌一次性、审计完整性、源码看守（含「按开关动态注册/撤销」）
pnpm test -- tests/second-opinion.test.ts
```

## 输入框命令：/wo-allow

在输入框 slash 菜单选择 `wo-allow`（或直接输入命令行）：

```
/wo-allow <目录绝对路径>
```

把目录加入**本会话白名单**（绑会话血缘根：本会话及其子代理生效），与三键卡片「总是允许该目录」是**同一条写入路径**（T25 会话白名单文件），可在会话页「白名单目录」中管理。要点：

- 只接受**绝对路径**（POSIX / Windows 盘符 / UNC 三形态）；`~`、`%USERPROFILE%`、`$env:USERPROFILE` 等家目录写法先展开再判定，无法解析时按 fail-closed 拒绝；
- 归一化折叠 `..` 与重复分隔符、去尾分隔符（保留 `C:\`、`/` 等文件系统根）；UNC 斜杠写法（`//server/share`）开头的双斜杠保留（`posix.normalize` 会折叠它，解析器会补回）；
- 空输入、相对路径、写回失败都返回错误文本，**绝不静默放行**——写回失败时该目录的访问仍会照常询问；
- **deny（`never-allow`）与敏感文件规则不因白名单放宽**：白名单只豁免普通越界询问；
- 命令执行的 `command/run`/`command/done` 生命周期由平台记录进会话日志（不是裸自定义事件）。

## 与 auto 插件共存

`renamePresetLabel` 默认 `false`，本插件不再改预设名，与 `@nanmicoder/dsh-auto-mode` 零冲突（也不再需要它的标签补丁）。若显式开启改名，auto 插件按标签匹配权限菜单的逻辑需要自行适配。

## 行为矩阵

### 会话档位 × 越界访问（composer 旁选择框，仅本会话生效）

| 会话档位 | 越界**读**（`read`/`read_image`/`glob`/`grep`） | 越界**写**（`write`/`edit`/`bash`/`pwsh`） | 敏感文件 | deny 规则 |
|---|---|---|---|---|
| **仅工作区内**（默认） | 弹三键 | 弹三键 | 弹三键 | 命中即拒 |
| **工作区外只读** | **放行** | 弹三键（shell 保守按写） | 弹三键 | 命中即拒 |
| **完全放开** | **放行** | **放行** | 弹三键 | 命中即拒 |

**档位作用域 = 血缘根**：档位挂在会话的**血缘根**（顶层主代理 id）上，不是挂在单个会话 id 上——主代理窗口与它的全部子代理窗口（`subagent`/`subagent_fork`）读写的是同一份值，任一处修改即刻对整个血缘生效，跨窗口/跨页面同步（Host 在 `setScope` 落库后广播 `settings/document-updated` 的 `scopeChanged`）。普通新会话默认「仅工作区内」；父会话不可解析或血缘成环时停在最后解析成功的节点并取该节点记录，无记录则回落最严档。

### 官方模式 × 会话档位（总开关=开；档位只放行本插件门禁，官方围栏始终叠加）

三键门禁与官方沙箱是**叠加**关系：门禁只决定"越界要不要问你"，实际执行仍受官方模式约束（批准 ≠ 越权）。以下均基于官方内置沙箱后端（含 win32 ACL runner）。

| 官方模式 | 仅工作区内（默认） | 工作区外只读 | 完全放开 |
|---|---|---|---|
| **read-only** | 越界读写都弹三键；批准后读可以，**写仍被官方只读围栏拒绝** | 越界**读**放行；越界写弹三键（批准了也写不了） | 越界读写都不弹，但官方只读围栏仍在：**写全拒** |
| **workspace-write** | 越界读弹 → 允许即读；越界写弹 → 允许后仍被写围栏拦（`FS_SANDBOX_DENIED`）→ 再走 `sandbox_permissions` 升权确认（**双确认**）；shell 命令内越界路径照弹 | 越界**读**放行；越界写照左侧的双确认链弹 | 越界读写都不弹；越界写仍走官方写围栏 + 升权链（`workspace-write` 的官方语义不变） |
| **danger-full-access** | **核心用例**：官方无任何围栏，越界读/写/搜索/shell **全部弹三键**（approval policy 为 `never` 也照弹）；批准后完全放行 | 越界**读**放行；越界写弹三键 | 越界读写全放行（仅敏感文件仍弹、deny 仍拦） |

**总开关=关**：任何档位都不生效（composer 的档位选择框也隐藏），纯官方行为——`read-only` 读随意、写全拒；`workspace-write` 越界读随意、越界写靠写围栏 + 升权；`danger-full-access` **⚠️ 完全裸奔**（无围栏、无门禁，代理可读写任意路径）。

敏感文件（弹三键）与「永不放行」规则（命中即拒）在上表**任何格子**都生效，与模式、档位无关。

通用规则（所有格子适用）：

- **deny 规则**优先级最高：命中直接拒绝、不弹窗，压过白名单、会话档位、总开关与平台临时区豁免（设置页可管理）；
- **会话档位**（composer 旁选择框）决定越界读写要不要问：**仅工作区内**=越界读写都问；**工作区外只读**=越界读放行、越界写问（shell 保守按写）；**完全放开**=越界读写都放行。档位与白名单是**叠加放行**（任一放行即免弹），但压不过 deny 规则，且只影响越界维度；档位的作用域是**血缘根**，主代理与全部子代理同值、任一处修改同步生效；
- **白名单目录**内免弹，等效工作区内：全局条目（设置页）处处生效；会话级条目（会话页「白名单目录」）仅本会话及其子代理生效（条目绑主会话血缘根，不同主会话互相隔离；存 `sessions/<主会话id>/whitelist.json` 文件，见「会话级白名单文件」）；询问卡片「总是允许本目录」写入**会话级**条目；另有**内置默认条目**：`<DSH_HOME>/dsh-runtimes/dsh-primary-runtime`、`<DSH_HOME>/skills`、`<DSH_AGENTS_HOME>`（默认 `~/.agents`；每次判定实时解析，处处生效、不可删除），当前会话血缘根自己的 `<DSH_HOME>/office-kit/outputs/session-<sha256 前 24 位>`（按会话隔离，跨会话仍询问），以及只读的附件存储与当前可用 skill 的本地资源目录（仅读取类工具，见「内置默认白名单」）；
- **敏感文件**（`sensitivePatterns` 命中的 basename）**工作区内也弹三键，且不受会话档位影响**（「完全放开」档也弹）：一次调用既越界又敏感只弹一次（原因合并）；"总是允许此类文件"按 **pattern** 持久化（`sensitiveAlways`），与目录白名单正交——"总是允许该目录"不会放行敏感文件；
- **平台临时区**默认免弹：`%TEMP%`/`os.tmpdir()` 下 `dsh-*` 或 `.dsh-*` 一级子目录（含子树）是 DSH 自己生成的落盘目录——`dsh-subprocess-*`（子进程大输出 spill）、`dsh-spill-*`（工具结果溢出）、`dsh-*`（沙箱受限进程的私有 TEMP）等，工具跟随 `spillPath` 或展开 `%TEMP%` 时不再询问；临时根本身、其下普通文件、其他位置的同名前缀目录照旧弹；
- 带 `sandbox_permissions` 的升权调用**仅当目标模式严格宽于本次调用的有效模式**（T55：0.4 起含 PTC 父级继承的升权；官方升权弹窗必现）时才跳过门禁（避免双弹窗）；重复（等于或窄于有效模式）或畸形的升权请求在官方侧**零弹窗**直接放行/报错，一律照走三键门禁，堵死"重复升权绕过"；
- 审批策略（`ask`/`never`）不影响门禁：弹窗不走 `ApprovalService`，`never` 会话也照弹。

推荐组合：

| 想要的效果 | 官方模式 | 总开关 | 会话档位 |
|---|---|---|---|
| 最强约束（默认建议） | `workspace-write` | 开 | **仅工作区内** |
| 只防读泄露、允许自由写 | 任意 | 开 | **工作区外只读** |
| 临时放开一个会话（探索 / 迁移数据 / 演示） | 任意 | 开 | **完全放开**（敏感仍弹、deny 仍拦） |
| 只要官方围栏 | 任意 | 关 | —（不生效） |
| ⚠️ 不推荐 | `danger-full-access` | 关 | —（裸奔，仅限一次性隔离环境） |

## 运行上下文注入

门禁开启时，插件向运行上下文快照注入一段 `workspace-only` 叙事（`systemPrompt.context`，**order 126**——排在官方 `sandbox:policy`（110）、`approval:policy`（115）与子代理 delegation（120/125）之后，作为权限语义的最后一句）。官方三段在 `danger-full-access` / `never` / 子代理会话里分别宣称"不限制文件修改""审批弹窗已禁用自动拒绝""权限固定不可放宽"，与门禁语义直接冲突（模型左右脑互搏），因此**每档文案都以优先级声明开头**：Workspace Only 开启期间，与本段冲突的 sandbox/approval 表述一律以本段为准。

文案按会话档位裁剪，内容包括：

- **工具口径**（与 `toolAccessKind` 一致）：`read`/`read_image`/`glob`/`grep` 算读；`write`/`edit` 算写；**命令行工具 `bash`/`pwsh` 一律按写计**（命令文本无法静态分辨读写，命令内任何越界路径都弹审批，即使命令只是读）；其他/未知工具保守按写。仅「工作区外只读」档展开此表（该档的口径边界最容易被误解）。
- **目录白名单列表**：注入当前会话**实际生效**的 always-allowed 目录（全局条目 + 归属本会话（血缘根）的会话级条目（白名单文件） + 内置默认 `dsh-primary-runtime`、`$DSH_HOME/skills`、`$DSH_AGENTS_HOME` 与当前会话自己的 office-kit 输出目录），标注"这些目录命中即放行、无提示"；超过 20 条截断显示。白名单变更后下一次上下文组装即生效（文案是活的回调，不是一次性快照）。
- **不变规则尾注**：三键语义（仅此一次/总是允许该目录/拒绝）、超时与无人应答=拒绝（fail-closed）、敏感文件任何档位都弹、deny 规则最高优先、不要用 `sandbox_permissions` 逃逸（仅严格升权跳过门禁）、卡片弹出后等待用户决策且拒绝后不要原样重试。

「完全放开」档只声明放行范围与残留约束（敏感仍弹、deny 仍拦），不列白名单（全部放行无意义）。

## 边界与残余面

- 收编是**工具层词法门禁**，非内核隔离。home 形态（`~`/`$HOME`/`${HOME}`/`%USERPROFILE%`/`%HOMEPATH%`/`$env:USERPROFILE`/`$env:HOMEPATH`）已统一展开为真实路径判定（单引号内的字面量除外）；扫描器看不到的路径（完全动态计算、其他环境变量拼接）是文档化的残余面，与 auto-mode 插件同级哲学。T53 起顶层字面量 `cd` 与同一命令内的简单字面量变量会参与解析；条件/scriptblock 内的 `cd`、动态变量、未知命令仍按保守回落。
- MSYS 盘符归一（T41）的**作用边界**：只在「一侧是盘符/UNC 形态」的比较里生效，另外三处按 Windows 宿主判定——`/wo-allow` 输入解析、白名单目录推导（卡片显示与白名单 key 同拼写）、平台临时目录豁免、`realpathCheck` 的复核路径。**多字母一级段不是盘符**（`/etc`、`/usr` 保持 POSIX 语义，不映射成 `E:\` 之类）；两侧都不是 Windows 形态时完全不归一（POSIX 主机上 `/c/Code` 是根下的 `c` 目录）。残余面：`/mnt/c/...`（WSL 写法）不映射，MSYS 里 `cd /c/Code && ...` 之后的**相对**路径按 shell 的当前目录解析，词法层看不到该状态，与其余相对路径同属既有残余面。
- 词法围栏**默认不解析符号链接**（残余面，T11）：工作区内符号链接指向区外时，路径仍是「工作区内」词法字符串 → 不拦截，底层 fs 操作会跟随链接越界——与 MiMo `AppFileSystem.contains` 同哲学（两边一致）。开启 `realpathCheck` 后，命中「工作区内」的路径经 `fs.realpath` 复核（对尚不存在的目标取最深存在祖先 canonicalize 后重拼余段，覆盖「写新文件、父目录是链接」场景；root 与目标双方都解析，macOS `/tmp`→`/private/tmp` 不误拒）：解析到区外改判越界照走三键，解析失败 fail-closed 按越界询问。残余面收窄但仍存：**白名单 / deny 规则仍按词法路径匹配**（链接路径与其真身不互通）。
- 默认只精确扫描 8 个工具（`read`/`write`/`edit`/`read_image`/`glob`/`grep`/`bash`/`pwsh`，误报低）；MCP/插件注册的其他工具默认不设防。开启 `scanAllTools` 进入全量保守模式：任何工具的参数里出现路径形状值都会判定，配合 `scanIgnoreTools` 豁免误报工具；shell 命令内的**相对**敏感路径（如 `cat .env`）不在词法扫描范围内。
- 在 workspace-write 会话，批准后的越界**写**仍受进程内写围栏拦截（`FS_SANDBOX_DENIED`），随后走 dsh 既有 `sandbox_permissions` 升权再确认一次——写操作始终需要明确同意；携带 `sandbox_permissions` 的调用仅在官方升权弹窗必现（目标模式严格宽于本次调用的有效模式；T55 起含父级继承）时跳过本插件门禁（避免双弹窗），重复/畸形升权照走三键。
- 三键卡片渲染依赖 Web 端（`conversation.composer` 槽位接管）；无 Web 客户端时回退通用问题卡片（TUI 等）→ 官方审批弹窗。卡片超时视为拒绝。设置 `fastDenyMs > 0` 可让无应答渠道的调用（后台/无 UI）秒级拒绝而不挂满超时（`fast-deny` 审计通道）。卡片席位按 `requestId` 去重；询问在 Host 侧结算（超时、批量放行、其他客户端作答）后广播 `askDone`，各端残留卡片自动撤下。**残留卡片的双保险**（T16）：回退问答卡在本地超时/迟到决策后一律 `abort`（平台随之撤卡，否则问答卡会永远留在 composer）；迟到挂载的卡片收到 `announce: {ok:false}`（Host 已结算）立即自清；另有本地自毁计时器（`dialogTimeoutMs` + 15 秒宽限）兜住 `askDone` 丢失的极端情形——本地撤卡不改裁决（Host 超时本来就 fail-closed 拒绝）。**卡片倒计时**（T29）：ask 载荷携带 `dialogTimeoutMs`，卡片自挂载起按秒递减显示剩余时间（回答后冻结、到 0 停在 0）；倒计时纯展示，超时仍由 Host 裁决（拒绝），载荷缺字段时不渲染倒计时、三键不受影响。
- composer 档位选择框与会话页「白名单目录」视图依赖 Web 端槽位（`conversation.input.left` / `conversation.view`，用 `@deepseek-ai/dsh-client-ui-primitives` 渲染）；TUI 等无此界面时档位保持「仅工作区内」，白名单只能从设置页或询问卡片维护。待审批徽章依赖 Web 端槽位（`conversation.session.header.actions`，会话标题栏的动作区；0.2.2-rc.3 起官方「N 个子智能体」入口已迁进会话面板，徽章仍留在标题栏）；子代理 ask 在父会话行的「待审批」黄点走平台 pending 投影（precedence -1 的影子交互，永不遮蔽官方审批卡与本插件卡片），不依赖额外槽位。插件详情页 Settings tab 的入口走 0.4.0-rc.2 的 `plugins.bundle.settings` 槽位（T56）；它按 `subject` 只在本 bundle 页渲染，0.3.x 没有该槽位时注册保持等待、不影响全局设置页。
- 档位的读写口径是**工具级**的：shell（`bash`/`pwsh`）命令内无法静态分辨读写，一律按写处理（「工作区外只读」下 shell 越界照弹）；`scanAllTools` 覆盖的未知工具同样保守按写。
- 沙箱执行约束全部沿用官方（含 win32 的 ACL 受限令牌 runner 与 `dsh-fs-sandbox` 写围栏）：本插件只在工具层加门禁，不改动任何沙箱后端。
- 会话档位的持久化尽力而为（ignorable 插件记录 + 进程内权威 + 下一次 turn 内补写）；极端丢失时门禁自动恢复为该**血缘**的初值（fail-safe）：回「仅工作区内」——任何情况都不会自动放宽到初值之上。记录只写在血缘根会话的日志上，子会话日志里历史遗留的旧定格记录不再参与读值（方向是收紧，以根为准）。
- 子代理档位**不再是一次性快照**：它和主代理共用血缘根上的同一个值（首个工具调用或界面首次查询时就把根的记录/实时值读到 `liveScope`），因此不存在「创建瞬间 vs 首次生效」的窗口差异；不同主会话互相隔离。

## 开发自检

```sh
pnpm install && pnpm build        # 类型检查（tsc --noEmit，strict）+ 构建 src/ → lib/（产物入库；改源码后必须重建并随源码同 commit）
pnpm test                         # 单点测试（node:test，tests/*.test.ts，函数级；单跑一个：--test-name-pattern="<名字>"）
node scripts/verify-scanner.ts   # 词法扫描用例（POSIX + Windows，含误报对照、语法层改善/回归组）
node scripts/verify-allow-command.ts  # /wo-allow 目录解析用例（家目录展开、绝对路径判定、归一化）
node scripts/verify-learn.ts     # 无感学习层用例（判决分类、形态签名、归纳回撤、L2 意图自动通过、LLM 组规则与 T57 屏蔽/恢复、可选服务经 ctx.get 的源码看守、fail-safe 降级）
node scripts/verify-session-cleanup.ts  # 孤儿会话白名单目录清理用例（已知 id 集合、宽限期、fail-safe）
node scripts/check-compat.ts     # 对本机 dsh 安装做契约自检（`--root <node_modules 目录>` 可核对未安装的 dsh）
```

实现结构：源码在 `src/`（TypeScript/TSX，strict 类型检查进 build 链）、构建产物在 `lib/`（`pnpm build` 生成，随 git 分发）。`src/host/scanner.ts`（纯词法扫描 + 读写口径 `toolAccessKind` + DSH_HOME 解析 + MSYS 盘符归一 `toWindowsSpelling`，可独立测试）、`src/host/ask.ts`（三键会合点与回退链）、`src/host/approval-compat.ts`（官方审批瀑布封装）、`src/host/session-state.ts`（会话档位三态与审计记录）、`src/host/session-whitelist.ts`（会话级白名单的文件持久化与迁移）、`src/host/session-cleanup.ts`（孤儿会话白名单目录清理，可独立测试）、`src/host/allow-command.ts`（`/wo-allow` 命令的目录解析，纯函数可独立测试）、`src/host/llm-bridge.ts`（可选宿主服务 `llm`/`agentDefaultModel` 的 `ctx.get()` 桥接，可独立测试）、`src/host/remote-service.ts`（client→host 管理 RPC）、`src/host/index.ts`（门禁装配）、`src/client/**`（React TSX 源码：设置页、composer 会话档位选择框、会话页「白名单目录」视图、会话标题栏待审批徽章与父会话行黄点，UI 组件用 `@deepseek-ai/dsh-client-ui-primitives` 的 `Menu`/`Input`/`Button`，与官方权限选择器同款）→ 构建为单文件 `lib/client.js`。

## 升级说明（会话级放飞 → 会话档位）

- 旧版的会话级「放飞」开关升级为三档档位：放飞中的旧会话读旧记录自动映射为**完全放开**，未放飞的映射为**仅工作区内**；
- `alwaysScope` 配置项已移除：询问卡片「总是允许该目录」现在固定写**会话级**条目（在会话页「白名单目录」管理），要全局放行请在 设置 → Workspace Only 手动添加；profile 的 `cordis.patch.yml` 若显式写过 `alwaysScope`，升级后删掉该行即可；
- 「总是允许该目录」新写的会话级条目只对本会话及其子代理生效（绑主会话血缘根）；旧的全局字符串条目保持处处生效；T9 时代按项目共享的 `{root, dir}` 条目已被软忽略（不匹配不显示，配置里留着也无害），重新授权即写成新会话级条目；
- **T25：会话级条目搬家**——不再存 profile 的 `cordis.patch.yml`（`always` 只留全局字符串条目），改存 `<DSH_HOME>/dsh-workspace-only-plugin/sessions/<主会话id>/whitelist.json`。升级后首次启动自动把 `always` 里残留的 `{session, dir}` 条目迁往对应文件（迁移失败的组留在 Config 里继续生效并自动重试）；管理 RPC 形状不变（`snapshot.always` 仍返回 `{session, dir}` / 字符串条目）。
- **T31：孤儿目录清理**——会话删除后残留的 `sessions/<主会话id>/` 目录自动清掉（启动时 + 每 24h 一轮；归档不清、删除才清，判据与 fail-safe 见「会话级白名单文件」节）。
- **T39：学习层重设计**——新增 L2 审批意图学习（特征=工具|命令名|目录，样本够且零拒绝的调用自动通过、`verdict: "auto-approved"`）、LLM 自动整理学习数据（`llmAssist` 可关，`llmModel` 默认跟随当前模型）与设置页「学习与自动整理」面板（重置学习数据/立即整理/模型选择）；L1 形态豁免与安全红线不变。管理 RPC 新增 `resetLearnData`/`learnedPolicies`/`removeLearnedPolicy(featureKey)`/`runLlmTidy`/`llmTidyRuns(limit)`。
- **T41：MSYS 盘符写法归一**——白名单写 `C:\Code`、命令里传 `/c/Code/x` 此前判成两个位置（`path.win32` 与 `path.posix` 语义各自逃逸），白名单永不命中、每次都弹卡片；现在两者互认，`/wo-allow /c/Code` 也写成 `C:\Code` 而不是另存一条互不命中的条目。`deny` 规则同样跨拼写匹配（底线规则不能因写法漏放）。多字母一级段（`/etc`、`/usr`）不映射为盘符。
- **T42：学习面板 inject 抛错**——`llm`/`agentDefaultModel` 是可选宿主服务，旧代码用 `ctx.llm` / `ctx.agentDefaultModel` 直访问，cordis 对未 inject 的属性直接抛 `cannot get property "…" without inject`（面板红字、「立即整理」不可用）。现在改由 `src/host/llm-bridge.ts` 经 `ctx.get()` 取用（不进 `inject`——cordis 没有可选 inject，缺服务的 composition 会让整个插件不激活），服务缺席时「整理」如实报失败而不是抛 inject 错误；RPC 本身失败时前端也不再把文案误报成「管理通道不可用」。
- **T43：`failed — db unavailable` 的根因**——整理服务在装配时把 `learnService.db` **对象快照**存进依赖，而 `learn.sqlite3` 是异步打开的（Flyway 迁移 + 建连接），装配那一刻拿到的是 `available: false` 的空实现 stub，于是「立即整理」此后永远返回 `failed — db unavailable`（库其实完好：表、迁移历史、数据都在）。现在依赖改成**取值函数** `db: () => learnService.db` + `ready` 信号（等首次打开完成，上限 10s，绝不挂住）；失败原因也不再被吞——`openLearnDb` 区分迁移失败/`migrations/` 缺失/driver 打不开，结果文案带具体原因。附带修掉：就绪前点「重置学习数据」静默失败（现在等就绪并回报结果）、界面直接显示宿主英文状态词（改本地化文案）、切换开关/模型不清旧结果快照。
- **T44：设置页状态开关改用官方 Switch**——设置 → Workspace Only 里三处「已开启 / 已关闭」文字按钮（顶部总开关、学习面板的「自动审批」与「用大模型自动整理学习数据」）全部换成 `@deepseek-ai/dsh-client-ui-primitives` 的 `Switch`（36×20 胶囊轨道 + 16px 圆钮，选中态 `--dsw-alias-brand-primary` 蓝色、未选中 `--dsw-alias-border-l3`），视觉状态由组件自带的 `role="switch"` + `aria-checked` 驱动，禁用态 `opacity: .5`；界面上不再出现「已开启/已关闭」两个词，配置字段、写回通道与点击语义（`enabled` / `autoApproveFromHistory` / `llmAssist`）一字未改。
- **T45：LLM 整理产出的组规则全是垃圾的根因**——现网 19 组里 12 组零样本、`&`/`$*`/`*xml*`/`foreach`/`if` 这些根本不是命令名、`dir` 一律是 `*`。逐条根因：①命令名口径错位（整理侧取 `approval_events.command` 的全文首词，L2 的 K1 取语法层的 `shapeSig[1]`，`$javap`/`&`/`[xml]$s` 这种脚本碎片因此成了「命令」）；②`parseTidyOutput` 只校验字符集与长度，不管语义；③零样组照落库；④落库只 upsert 本轮、从不清理不再产出的旧组；⑤组先验绕过目录维度且多个命中组**累加**（同一 K1 行被重复计数）；⑥prompt 里「空串表示该维度不限」直接诱导模型全填 `*`；⑦`lastRunAt` 是内存变量，重启后立刻白跑一轮；⑧投影把扫描器误报的模式串（`\target\`、`/fire/|"/law/…`）当真目录发给模型。修法：审批事件在弹窗那一刻落 `command_name`（与 K1 同源）、`parseTidyOutput` 逐组过滤纯通配/空串的 `dir` 与 `tool`、零样组不落库、僵尸组清理、`isConcreteGroup` 收紧组先验（且只取样本量最大的命中组、不累加）、prompt 重写为「dir 必填且只能写真实目录或前缀 + `*`」、`lastRunAt` 从 `llm_tidy_runs` 恢复、投影先过 `looksLikeDir`；设置页新增组规则可见面与删除按钮（Remote `llmGroupRules` / `removeLlmGroupRule(id)`）。存量 19 条垃圾组由迁移 `0004` 直接 DROP 重建清空。
- **T49：模型配置独立成「插件用模型」区块**——`llmModel` / `llmReasoningEffort` 从「学习与自动整理」面板里移出来，成为设置页一个**独立区块**「插件用模型」，语义明确为**插件级通用模型**（插件内所有需要大模型的功能共用这一份：LLM 整理 + T48 超时二次复核）。显示名从「整理用模型」改为「插件用模型」，**字段名、类型与默认值一字未改**（仍是 `llmModel` / `llmReasoningEffort`，`"auto"` / `"default"`，写回仍走 `settings.mutate`），因此**升级不丢用户已选模型**、无需迁移；文案键 `learn.model` 被 `pluginModel.*` 取代（旧键删除，学习面板留一行「本面板的模型取自上方的『插件用模型』」指引）。
- 管理 RPC 有变更（若你有脚本直调 `workspaceOnly/*`）：`setBypass(sessionId, enabled)` → `setScope(sessionId, scope)`（`scope` ∈ `workspace` / `outside-read` / `outside-write`），新增 `addGlobalAlways(dir)`，`snapshot` 的 `sessions[]` 由 `bypass: boolean` 改为 `scope: string`。
- 管理 RPC 的 `args` 字段名（`sessionId`/`scope`/`dir`/`entry`/`requestId`/`choice`）即各方法的 wire 契约，由插件注册的 strict 调用描述符固定（此前源码签名推断的方式在压缩产物上会全部报 `args fields do not match the descriptor`）；改方法签名或调用载荷后跑 `node scripts/verify-remote-service.ts` 核对三方一致。

## 升级说明（dsh 0.3.0-rc.1 适配）

门禁语义、Config 字段形状、管理 RPC、`learn.sqlite3` schema 与 `sessions/<id>/whitelist.json` 格式**全部不变**；本次只跟进 dsh 平台侧的契约迁移：

- **插件记录通道换包**：`appendPluginRecord`/`pluginRecordOf` 随 `Session` 实现从 `@deepseek-ai/dsh-session` 迁到 **`@deepseek-ai/dsh-session-store`**（0.2.3-alpha.3 起 `dsh-session` 只留事件与类型定义、不再是插件）。会话档位与审计记录的读写路径不变，已发布会话无需迁移。
- **工作区根改跟会话当前目录**：门禁边界取 `ctx.workingDirectory.get(session)`（与 `dsh-sandbox-policy` 同一口径），`session.header.cwd` 只作回落。会话经 `workspace-root/change` 换目录（worktree 等）后，门禁边界跟着走——此前会把新目录当外部多问、把旧目录当内部放行。
- **模型目录端点迁移**：设置页「学习与自动整理」的模型下拉改读 `remote.models.catalog()`（0.2.3-alpha.3 起模型目录归 `models` Remote 命名空间）；旧宿主仍回落 `remote.session.modelCatalog()`，两版都能取到目录。
- **权限叙述换来源**：`systemPrompt.context` 的会话从 `context.session` 取（0.3.0-rc.1 的 `AssembleContext` 新增该字段；旧版本只有 `agent.session`，两者都读），并标 `required: true`——composition 关掉可选运行时上下文时这段权限叙述仍会进系统提示。
- **deny 的结构化错误补 `name`**：`info` 同时带 `name`（工具名）与 `code`（`workspace-only/<cause>`），与 `dsh-tools` 的 `ToolErrorInfo` 必填形状一致。
- **`renamePresetLabel` 广播目录失效**：改名后 `emit("permission-presets/catalog-changed")`，已连接客户端不再显示旧标签。
- **「关闭=工具不可见」改动态注册**（T48/T51）：0.3.0-rc.1 的 `ctx.tools.register(tool)` 是单参、注册期 `when` 条件已移除（`tool-registry-roots`：step-time 工具条件改为「由 provider 按 Agent 提供」），多传的第二参会被**静默忽略**——那会让二次审批工具在开关关闭时仍然可见。现改为按开关**动态注册/撤销**（设置写回触发同步），语义仍是「关闭 = 对 agent 完全不可见」。
- **Node 要求**：dsh 0.3 起要求 Node `^24.22.3 || >=26.13.1`（`engines` 已同步）。

设计与 DSH 运行时契约详见 [`docs/increment-plan.md`](docs/increment-plan.md)（含实现中发现的契约出入记录）。

## 升级说明（dsh 0.4.0-rc.2 适配 · T55）

本次目标为 `C:\Code\deepseek-harness` 的 **v0.4.0-rc.2**。门禁语义、Config 形状、管理 RPC、`learn.sqlite3` schema 与 `sessions/<id>/whitelist.json` 格式**全部不变**，无数据迁移。逐项源码核对见 [`docs/dsh-0.4.0-rc.2-migration.md`](docs/dsh-0.4.0-rc.2-migration.md)。

- **PTC 父级升权继承（真正影响门禁的语义变化）**：0.4 的 `sandboxPolicy.resolve()` 新增 `parent`；`run_code` 外层获批的升级登记在执行令牌上，内层工具经 `exec.parent.token` 继承。`approveEscalation` 对「等于/更窄于继承后有效模式」的 `sandbox_permissions` 不再弹官方确认。旧判定只拿会话 standing mode 比较，会把这类请求误当「官方必然弹窗」而跳过本插件的三键门禁。现由 `src/host/escalation-gate.ts` 与调用点把 `exec.parent?.token` 交给 `resolve({session, parent})` 取**有效模式**再判断；0.3 没有 `parent`，请求对象不加该字段，行为不变。回归由 `tests/escalation-gate.test.ts`、`scripts/verify-escalation-gate.ts` 与 `check-compat` 新增探测 11b 看守。
- **peerDependencies**：新增上一节的宿主契约声明（`@deepseek-ai/dsh-* >=0.3.0-rc.1 <0.5.0-0`、cordis `>=4.2.0 <5.0.0`、schemastery `>=3.20.0 <4.0.0`）。用 0.4.0-rc.2 源码的 `evaluatePluginCompatibility` 验证：`0.3.0-rc.1`/`0.3.0-rc.4`/`0.4.0-rc.1`/`0.4.0-rc.2`/`0.4.9` 通过，`0.2.2-rc.5` 与 `0.5.0-0` 被拒。未加 `engines.dsh`（它会覆盖并让所有 dsh peer 检查失效）。
- **依赖对齐**：`@deepseek-ai/*` devDependencies 钉 `0.4.0-rc.2`，cordis `4.3.0`，schemastery `3.21.0`；锁文件同步。pnpm 12 的供应链时效策略把 16 个新发布 rc 包写入 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`，随本次依赖升级入库，否则干净环境安装会被拦。
- **Cordis 4.3 关联服务键迁移暂缓**：指南要求 `inject`/`ctx.get` 的 `remote.settings`/`remote.session`/`remote.models` 改写成 `remote:settings` 等；0.4.0-rc.2 内置 `normalizeServiceName` 仍把旧 `.` 键映射到 `:`（指南说明是过渡兼容），而 0.3.x 的 Cordis 4.2 不认 `:`。为保住 0.3.x 回落，本插件当前继续使用旧键；**0.4.0-rc.2 下经兼容层正常生效**，以后取消 0.3 兼容时一次性迁移。
- **复核无需改动**：`tools/pre-execute`、`ctx.tools.register` 单参、审批 waterfall/结果词汇、`appendPluginRecord`、`settings/document-updated` 跨语义转发（转发层仍只做 lossless-JSON 断言）、`userQuestions.ask`（对子代理的 `DELEGATED_CALLER` 0.3 已有，原已按回退处理）、`systemPrompt.context`、`commands`、`permissionPresets`、`workingDirectory.get`、`sessionQuery.listSessions().header`、typert `register` 描述符、Gateway `{args}` RPC、`remote.settings.describe()/mutate()`、`remote.models.catalog()` 返回形状，以及客户端既有的 5 个槽位（T56 另加 `plugins.bundle.settings`，见下）、pending 交互仍按 `instanceof` 选举、行状态仍认 `approval`、`uiWorkspace.openSession`、`sessions.subagentAddress`、`SessionSummary.displayTitle/parentId`。`cordis-event-options`、`cordis-std-timer` 与 0.4 的 workspace 环境/`transcript-width-variables` 等指南对本插件不适用（依据见迁移记录）。
- **验证（T55 当时）**：`pnpm build`（含 `tsc --noEmit`）通过；`pnpm test` 208/208；`verify-scanner` 326/326、`verify-allow-command` 38/38、`verify-learn` 98/98、`verify-session-cleanup` 14/14、`verify-second-opinion` 42/42、`verify-remote-service` 65/65、`verify-escalation-gate` 19/19；`check-compat --root tmp\compat\profiles\probe-0402\node_modules` 23/23，对 0.3.0-rc.1 探针与旧的已安装 0.3.0-rc.4 各 22/22（11b 在老宿主自动跳过）。**未做真机安装/升级**（本机没有最新 rc；按要求不向本机 profile 安装），0.4.0-rc.2 的结论来自源码逐项核对 + npm 发布产物探针。

## 升级说明（插件详情页设置入口 · T56）

DSH 0.4.0-rc.2 的插件详情页（Plugins → Workspace Only → 设置）提供了 bundle 专属的 `plugins.bundle.settings` 槽位（list/root，owner props 带 `subject`）。本插件在保留「设置 → Workspace Only」`settings.section` 入口的同时，把同一份 `WorkspaceOnlySection` 接到这个槽位：

- 只在 `subject.kind === "bundle"` 且 `subject.pkg.name === "dsh-workspace-only-plugin"` 时渲染（`src/client/plugin-settings.ts` 的 `isOwnPluginBundleSubject`）；其他插件、row、item 页返回 `null`，不会误显示。
- 复用同一个 `injected` 工厂、`controller.store` 与 `load`/`select`，不复制表单/状态/请求；设置页的字段、RPC 与持久化格式零变化。
- 为什么不能只靠 `settings.section` 自动归属：bundle 页的 `bundleSections()` 在本 bundle 的 row `moduleName` 等于 package name 时直接排除该 section；本插件的 `workspace_only` 行正是这种情况。
- 0.3.x 宿主没有 `plugins.bundle.settings`，`ctx.slots.inject()` 会等待（不抛错），旧入口不受影响；新槽位只在 0.4+ 的插件页生效。
- 看守：`tests/plugin-settings.test.ts`（predicate 5 项）、`scripts/verify-plugin-settings-slot.ts`（14 项，含源码与 `lib/client.js`）、`check-compat` 探测 19（0.4 探针 24/24；0.3.0-rc.1 探针仍 22/22，打印旧宿主 note）。本次全量：`pnpm build` 通过、`pnpm test` 213/213；既有 verify 全部通过（scanner 326、allow 38、learn 98、session-cleanup 14、second-opinion 42、remote-service 65、escalation-gate 19）。
