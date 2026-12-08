# dsh-pr-desk

跨仓库看「我提的 PR 现在都卡在哪」。

写它的原因只有一个：**`gh pr checks` 会漏掉卡在 `action_required` 的 workflow。**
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

本插件把这件事查清楚，并把它写成一行结论：`CI 等人批（11 个：Zanadir Scan、…）`。

## 它还会告诉你「这个按钮你能不能自己点」

同样是 `action_required`，处境完全不同：

- 仓库是自己的 / 有写权限 → **你能去点**，点完就跑了
- 只是提 PR 的外部贡献者（只有 `pull`）→ **点不了**，只能去催维护者

看板把这两种分开写，表头直接给汇总：

```
卡在「等人点批准」3 条（你的权限都点不了，得催维护者） · 等人评审 1 条 · ...
卡在「等人点批准」2 条（其中 1 条你能自己点） · ...
```

每行也会补一句 `，你能点` / `，只能等维护者`。

权限用 `gh api repos/{owner}/{repo} --jq '.permissions'` 查，按仓库缓存 1 小时。
**不要**用 `repos/{owner}/{repo}/collaborators/{user}/permission` —— 那个接口自己
要求写权限，没有写权限的人查自己也是 403（实测五个仓库全 403）。
查不到权限时只写「CI 等人批」，**不猜**你能不能点。

## 三个工具

| 工具 | 干什么 |
|---|---|
| `pr_desk_status` | 看板。一次列出所有 PR 现在卡在哪（等人点批准 / 等人评审 / 要求修改 / 没人理），还开着的按「最久没动」排前面，每行标「停了多久」，并区分「等人批」你能不能自己点 |
| `pr_desk_pr` | 单条深挖。CI 每一项的结论、最近评审、最近提交、你在这仓库的权限 |
| `pr_desk_watch` | 关注列表。把常看的仓库存下来，之后看板默认只看这些 |

`state` 支持 `open` / `closed` / `merged` / `all`。注意这里有个坑：
`gh search prs --state` **只认 open|closed**，传 `merged` 会直接报错；已合并得走
`--merged` 开关，而且它返回的 `state` 是**小写**，`gh pr view` 返回的是**大写**，
中间必须归一。（两处都在 2026-12-07 修过。）

## 装法

```powershell
# 1. 加进 profile（link: 指向源码目录，改了立即生效不用重装）
cd C:\Users\30448\.dsh\profiles\desktop
pnpm add "link:D:/dsh-plugins/dsh-pr-desk"

# 2. 在 package.json 的 dsh.profile.bundles 里加一行 "dsh-pr-desk"

# 3. 重启 DSH
```

依赖：`gh` CLI 且已 `gh auth login`（token 在 gh 自己的钥匙串里，插件不碰凭证）。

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
npm run check          # 四个文件语法
node test/apply.mjs    # 不联网：假 ctx + 纯函数（state 归一、idleText、blockageOf、权限话术）
node test/smoke.mjs    # 真跑：打真 gh API
```

`test/smoke.mjs` 会临时往关注列表里加三个仓库再删掉；**只删它自己新加的**，
你原有的关注不会被清。它也不再断言「某条 PR 一定有 action_required」——
那是别人的仓库，状态随时会变，断言它就是给自己种假红。

## 目录

```
lib/gh.js      gh 调用 + 错误话术 + 取数（含 normalizeSearchRows 纯函数）
lib/store.js   关注列表与缓存（原子写）
lib/tools.js   三个工具的定义与渲染
lib/index.js   插件入口（apply(ctx)）
test/apply.mjs 不联网单测
test/smoke.mjs 冒烟测试
```

## License

MIT
