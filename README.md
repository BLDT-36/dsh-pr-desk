# dsh-pr-desk

看一条 PR 为什么还没合，以及**那个卡点是不是你自己能解决的**。

市面上看 PR 的工具大多在回答「我有哪些 PR」。这个只回答三件事：

1. **它卡在哪** —— 全部卡点，不是一个
2. **该谁动手** —— 你能修 / 等维护者 / 等评审人 / 等 CI
3. **下一步做什么** —— 具体到命令或链接，不是「请处理一下」

`gh pr view` 只会把 mergeState、reviewDecision、statusCheckRollup 三坨原始数据丢给你，
剩下的自己拼。而这个拼法恰恰容易错：`mergeState: BLOCKED` 可能是冲突、可能是缺评审、
也可能是分支保护规则要求的某一条你没满足——三者的处理方式完全不同。

## 写它的两个起因

**起因一：`gh pr checks` 会漏掉卡在 `action_required` 的 workflow。**

外部贡献者第一次给某个仓库提 PR 时，GitHub 会把所有 workflow 挂起等维护者点
「Approve and run」。这时候：

- PR 页面上什么都不显示（不是红色，不是黄色，就是不显示）
- `gh pr checks` 说 `no checks reported`
- `gh pr view --json statusCheckRollup` 里只有那一条本来就跑了的（比如 snyk）

于是你以为「这仓库没配 CI」，实际上是十一条流水线在等人点一个按钮。

实测样本（`MustacheCase/zanadir#819`，2026-12-06）：

```
gh pr checks 819
→ security/snyk (mustachecase)	pass	0	https://...

gh api repos/MustacheCase/zanadir/actions/runs?head_sha=69cc5222...
→ 11 个 workflow，conclusion 全是 action_required
   Zanadir Scan / License Compliance Scan / Vulnerability Scan / Secrets Scan /
   Test And Build / IaC Security / EOL Scan / Automated Code Review /
   Agent Skill Security / Workflow Security / CodeQL Advanced
```

**起因二：一个 PR 常常同时卡在三件事上。**

「有冲突 + CI 红了 + 三周没人评审」——旧的实现用 `return` 逐条短路，
只会报第一个命中的原因。你按它修完冲突，再跑一次，它说 CI 红了；
修完 CI 再跑，它说没人评审。每次只给一条，等于让你把同一个问题重问三遍。

现在 `diagnose()` 一次算完所有卡点，排序规则是**能自己动手的排最前面**。

## 卡点分五种归属

判断顺序就是「先做能做的」，因为报告「等别人」对用户毫无行动价值：

| owner | 含义 | 典型卡点 |
|---|---|---|
| `me` | 我能自己修 | 冲突、落后主干、CI 红了、要求修改、草稿、且我有写权限去点 Approve |
| `maintainer` | 等维护者 | CI 卡在 action_required 但我没写权限、pre-receive 钩子没过 |
| `reviewer` | 等评审人 | 已请求某人 / 没人被指定 |
| `ci` | 等 CI 自己跑完 | 还在 pending、GitHub 还在算能不能合 |
| `unknown` | 看不出原因 | 被分支保护挡着但查不到具体缺哪条 |

整条 PR 的裁决（`verdict`）：有 `me` 就是 **该你动**，只有人是 **等别人**，
只剩 CI 是 **等 CI**，什么都没有就是 **可合**。

看板按这四组分开列，而不是按接口返回顺序平铺——平铺的列表看不出先做哪个。

## 它还会区分「这个按钮你能不能自己点」

同样是 `action_required`，处境完全不同：

- 仓库是自己的 / 有写权限 → **你能去点**，点完就跑了
- 只是提 PR 的外部贡献者（只有 `pull`）→ **点不了**，只能去催维护者

看板每行直接写 `，你能点` / `，只能等维护者`，表头给汇总：

```
卡在「等人点批准」3 条（你的权限都点不了，得催维护者）
卡在「等人点批准」2 条（其中 1 条你能自己点）
```

权限用 `gh api repos/{owner}/{repo} --jq '.permissions'` 查，按仓库缓存 1 小时。
**不要**用 `repos/{owner}/{repo}/collaborators/{user}/permission` —— 那个接口自己
要求写权限，没有写权限的人查自己也是 403（实测五个仓库全 403）。
查不到权限时归 `unknown`，**不猜**你能不能点。

## 三个工具

| 工具 | 干什么 |
|---|---|
| `pr_desk_status` | 看板。按「该你动 / 等别人 / 等 CI / 可合 / 已结束」五组列出，组内最久没动的在前，每行把**全部**卡点用 ` + ` 连起来 |
| `pr_desk_pr` | 单条深挖。先给「卡在哪」（编号列出、带归属和修法），再给「下一步」，最后才是状态/CI/评审明细 |
| `pr_desk_watch` | 关注列表。把常看的仓库存下来，之后看板默认只看这些 |

`state` 支持 `open` / `closed` / `merged` / `all`。注意这里有个坑：
`gh search prs --state` **只认 open|closed**，传 `merged` 会直接报错；已合并得走
`--merged` 开关，而且它返回的 `state` 是**小写**，`gh pr view` 返回的是**大写**，
中间必须归一。（两处都在 2026-12-07 修过。）

## 装法

从 npm 装（推荐）：

```bash
dsh plugin --profile web add dsh-pr-desk
```

然后重启 DSH。插件在启动时一次性加载，**不重启改动不生效**。

本地开发时用 link 指向源码目录，改完立即生效：

```powershell
cd C:\Users\30448\.dsh\profiles\desktop
pnpm add "link:D:/dsh-plugins/dsh-pr-desk"
# 再在 package.json 的 dsh.profile.bundles 里加一行 "dsh-pr-desk"，然后重启
```

依赖两件东西：

- **`gh` CLI 且已 `gh auth login`** —— 插件调 `gh` 拿数据，token 留在 gh 自己的钥匙串里，插件不碰凭证。
- **一个 git 仓库目录**（可选）—— 只有「本地检出 PR 分支」这个功能需要，其它功能纯走 API。


## 状态文件

关注列表与缓存存在 `~/.dsh-pr-desk/state.json`（可用 `DSH_PR_DESK_HOME` 改）。
**故意不用 `ctx.fs`**：它在会话工作区外默认拒写，而关注列表必须跨会话保留。

缓存 TTL：PR 状态 5 分钟（`refresh: true` 跳过），仓库权限 1 小时。

## 已知边界

- **只查自己的 PR**（`--author @me`）。要看别人的 PR 得改 `searchMyPrs` 的参数。
- **workflow run 只按 `head_sha` 查**。如果 CI 是通过 `workflow_dispatch` 之类在别的
  commit 上触发的，查不到。
- **权限是按仓库查的，不是按 PR 查的**。同仓库不同 PR 权限一样，所以缓存 1 小时没问题；
  但你刚被加进某个仓库，看板最多 1 小时后才反映过来（`refresh: true` 可强刷）。
- **没有桌面/客户端 UI**，纯工具。要面板得另写 `client.js`（本包没有 `dsh.client` 字段，
  不会往网页里注入任何东西）。
- `gh search prs` 有速率限制，看板默认 limit 30，别一次拉到 100 条全深挖。

## 开发

```powershell
cd D:\dsh-plugins\dsh-pr-desk
npm run check          # 七个文件语法
node test/apply.mjs    # 不联网：假 ctx + 纯函数（state 归一、idleText、blockageOf、权限话术、diagnose 全套）
node test/smoke.mjs    # 真跑：打真 gh API
npm run test:schema    # 真校验器：schema 合法 + 输出值类型对得上
```

`test/apply.mjs` 里 diagnose 那一段是本包最要紧的测试：它给每种卡点都造了一条 PR，
验 kind / owner / verdict / nextAction 四个字段。改诊断逻辑时先跑它。

`test/smoke.mjs` 会临时往关注列表里加三个仓库再删掉；**只删它自己新加的**，
你原有的关注不会被清。

⚠️ 它**不断言某条 PR 的具体状态**（`state === 'OPEN'` 这种）。那是别人的仓库，
人家什么时候点合并不由我们决定——2026-12-08 就因为两条样本 PR 被合掉而假红过一次。
现在只验证「字段在合法取值里」和「诊断与文本自洽」。

### 为什么有一个 schema 测试

DSH 的工具 schema 只支持一个很小的子集：`type` / `oneOf` / `properties` / `required` /
`additionalProperties` / `items` / `enum` / `const`，外加 `description` / `title` /
`default` / `examples` 四个注解。写了子集外的关键字（`minimum`、`format`、`pattern`…），
**注册那一刻就抛 `UNSUPPORTED_SCHEMA`，整个插件起不来**——而这个错只在 DSH 重启时暴露。

第二类更隐蔽：schema 写 `type: 'string'` 但代码返回了 `null`，输出校验会判类型错。
本包就踩过——`canApprove` 查不到权限时是 `null`、`ci` 没跑过时是 `null`，
改成 `oneOf: [{type:'boolean'},{type:'null'}]` 才对。

`test/schema.mjs` 用的是**从本机 `app.asar` 抽出来的内核校验器本体**
（`test/_extract.py` 生成，不进版本库），所以它验的就是 DSH 重启时会跑的那段代码。

```bash
npm run extract-schema   # 重建校验器（DSH 升级后重跑一次）
```

找不到校验器时 `test:schema` 会打印提示并跳过，不会假装通过。

## 目录

```
lib/gh.js      gh 调用 + 错误话术 + 取数
lib/store.js   关注列表与缓存（原子写）
lib/tools.js   卡点诊断 + 三个工具的定义与渲染
lib/index.js   插件入口（apply(ctx)）
test/apply.mjs 不联网单测（含 diagnose 全套）
test/smoke.mjs 冒烟测试（打真 API）
test/schema.mjs schema 与输出值校验（用 DSH 内核的真校验器）
test/_extract.py 从 app.asar 抽出内核校验器（生成 test/_dsn-jsonschema.mjs）
```

## License

MIT
