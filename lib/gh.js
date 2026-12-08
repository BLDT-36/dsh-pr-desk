/**
 * gh 调用层：把 `gh` CLI 的几次调用包成 Promise，统一超时、统一错误话术。
 *
 * 为什么走 gh 而不是直接打 REST：
 *   1. 用户已经 `gh auth login` 过，token 在 gh 自己的钥匙串里，插件不碰凭证；
 *   2. gh 会自动跟随企业/代理设置，换机器不用改代码；
 *   3. 出问题时报错原文（不是 fetch failed）能直接给到模型看。
 *
 * 实测出来的三条坑，写在这里免得以后重踩：
 *   - `--author @me` 在 PowerShell 里会被当成开关吃掉，必须传字面量 '@me'（引号）。
 *   - `gh pr view --json statusCheckRollup` **看不到** 卡在 `action_required` 的
 *     workflow —— 那种 run 既不算 pending 也不算 failure，rollup 里干脆没有。
 *     真正的卡点要靠 `actions/runs?head_sha=`，这是本插件存在的第一个理由。
 *   - `gh pr checks` 没 check 时退出码是 1，不能用退出码判断成败。
 */
import { execFile } from 'node:child_process';

/** 默认单次 gh 调用超时。搜索类全局接口偶尔慢，给足 90 秒。 */
const DEFAULT_TIMEOUT_MS = 90_000;

/** 把 gh 的 stdout 当 JSON 解析；空输出返回 null 而不是抛。 */
function parseJson(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return null;
    return JSON.parse(trimmed);
}

/**
 * 跑一次 gh 并把 stdout 按 JSON 解析。
 *
 * @param {string[]} args   gh 的参数数组（不经过 shell，避免引号地狱）
 * @param {object}   opts   { timeoutMs, allowFail }
 * @returns {Promise<any>}  解析后的 JSON；allowFail 且失败时返回 null
 */
export function ghJson(args, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
        execFile('gh', args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
            if (err) {
                const detail = String(stderr || err.message || '').trim();
                if (opts.allowFail) {
                    resolve({ ok: false, error: detail || 'gh 调用失败', stdout: String(stdout ?? '') });
                    return;
                }
                reject(new Error(formatGhError(args, detail)));
                return;
            }
            try {
                resolve(parseJson(stdout));
            } catch (e) {
                reject(new Error(`gh 返回的不是合法 JSON（${args.join(' ')}）：${e.message}\n前 300 字：${String(stdout).slice(0, 300)}`));
            }
        });
    });
}

/** 把 gh 的原始报错翻成「为什么 + 怎么办」。 */
export function formatGhError(args, detail) {
    const text = String(detail || '');
    const cmd = 'gh ' + args.join(' ');
    if (/not logged in|authentication|401|requires authentication/i.test(text)) {
        return `gh 没有登录（或 token 过期）。\n命令：${cmd}\n原始报错：${text}\n\n处理：在终端跑一次 \`gh auth login\`，选 GitHub.com → HTTPS → 浏览器授权。勾上 repo 与 read:org 两个 scope。`;
    }
    if (/could not resolve host|dial tcp|timeout|ETIMEDOUT|ECONNRESET|proxyconnect/i.test(text)) {
        return `连不上 GitHub（网络/代理问题）。\n命令：${cmd}\n原始报错：${text}\n\n处理：确认代理在跑（本机常用 http://127.0.0.1:7890），必要时设 HTTPS_PROXY 环境变量后重试。`;
    }
    if (/rate limit|secondary rate/i.test(text)) {
        return `撞到 GitHub 限流了。\n命令：${cmd}\n原始报错：${text}\n\n处理：等 1～2 分钟再试；批量查询时把 repos 收窄。`;
    }
    if (/Could not resolve to a PullRequest/i.test(text)) {
        // 实测原文：GraphQL: Could not resolve to a PullRequest with the number of 99999999.
        // 这条最常见的原因是编号写错，不是权限问题 —— 别把它归到 404 那类里去。
        return `${cmd.split(' ').slice(0, 4).join(' ')} 找不到这个编号的 PR。\n命令：${cmd}\n原始报错：${text}\n\n处理：核对 PR 编号；也可能是仓库写错（同名仓库很多）。`;
    }
    if (/not found|404/i.test(text)) {
        return `目标不存在或没有权限（私有仓库未授权时会报 404 而不是 403）。\n命令：${cmd}\n原始报错：${text}`;
    }
    return `gh 命令失败。\n命令：${cmd}\n原始报错：${text}`;
}

/** 把 `gh search prs --json ...` 的一行规整成内部形状。 */
export function normalizeSearchRow(r) {
    return {
        repo: r?.repository?.nameWithOwner ?? '',
        number: r?.number,
        title: r?.title ?? '',
        url: r?.url ?? '',
        // ⚠️ `gh search prs --json state` 给的是**小写**（open/closed/merged），
        // 而 `gh pr view --json state` 给的是**大写**（OPEN/CLOSED/MERGED）。
        // 这里统一成大写，下游 blockageOf / 过滤都按大写判断。
        state: String(r?.state ?? '').toUpperCase(),
        draft: Boolean(r?.isDraft),
        updatedAt: r?.updatedAt ?? ''
    };
}

/**
 * 规整 + 按 state 过滤。抽成纯函数是为了不联网也能单测。
 *
 * `--state closed` 会把 merged 一起带回来（GitHub 的 closed 含 merged），
 * 所以这里再按大写 state 精确分一次。
 */
export function normalizeSearchRows(rows, state) {
    if (!Array.isArray(rows)) return [];
    const mapped = rows.map(normalizeSearchRow).filter((r) => r.repo && r.number);
    if (state === 'closed') return mapped.filter((r) => r.state !== 'MERGED');
    if (state === 'merged') return mapped.filter((r) => r.state === 'MERGED');
    return mapped;
}

/**
 * 查当前 token 在某个仓库的权限。
 *
 * 用途：`action_required` 的 workflow 只有**有写权限**的人（admin / maintain / push）
 * 才能点「Approve and run」。只有 pull 的贡献者点不了，只能等。
 * 看板把这两种情况分开，才知道该「自己动手」还是「去催人」。
 *
 * ⚠️ 别用 `repos/{owner}/{repo}/collaborators/{user}/permission` —— 那个接口
 * 自己要求 push 权限，没有的人查自己会直接吃 403（实测五个仓库全 403）。
 * `repos/{owner}/{repo}` 返回体里的 `permissions` 字段没这个门槛，查自己准。
 *
 * @returns {Promise<null|{admin:boolean,maintain:boolean,push:boolean,pull:boolean,triage:boolean,canApprove:boolean}>}
 */
export async function repoPermission(repo) {
    const data = await ghJson(['api', `repos/${repo}`, '--jq', '.permissions'], { timeoutMs: 30_000, allowFail: true });
    if (!data || data.ok === false || typeof data !== 'object') return null;
    const p = {
        admin: Boolean(data.admin),
        maintain: Boolean(data.maintain),
        push: Boolean(data.push),
        pull: Boolean(data.pull),
        triage: Boolean(data.triage)
    };
    // 能点「Approve and run」的门槛是写权限；triage 不够。
    return { ...p, canApprove: p.admin || p.maintain || p.push };
}

/**
 * 取「我提的所有 PR」的骨架：仓库、编号、标题、URL。
 * 只走一次全局搜索，快（几百毫秒），用来给下面的逐个深挖做输入。
 *
 * ⚠️ `gh search prs --state` **只认 open|closed**（`gh search prs --help` 原文：
 * `Filter based on state: {open|closed}`）。传 `--state merged` 会直接报错退出。
 * 想只看已合并的要走 `--merged` 开关（帮助里自己的例子：
 * `gh search prs --assignee=@me --merged`）。这一条踩过，别再传 merged 给 --state。
 *
 * @param {object} opts { state: 'open'|'closed'|'merged'|'all', limit }
 */
export async function searchMyPrs(opts = {}) {
    const state = opts.state ?? 'open';
    const limit = String(opts.limit ?? 100);
    const args = ['search', 'prs', '--author', '@me', '--limit', limit,
        '--json', 'repository,number,title,url,state,isDraft,updatedAt'];
    if (state === 'merged') {
        // `--merged` 自己就限定了只看已合并，不需要也不允许再叠 --state。
        args.push('--merged');
    } else if (state === 'closed') {
        args.push('--state', 'closed');
    } else if (state !== 'all') {
        args.push('--state', 'open');
    }
    const rows = await ghJson(args, { timeoutMs: 60_000 });
    return normalizeSearchRows(rows, state);
}

/**
 * 深挖单个 PR：合并状态、评审决定、评审人、评论数、最近一次提交。
 * 这些是 `gh pr view --json` 能一次给全的。
 */
export async function prDetail(repo, number) {
    const fields = 'number,title,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,'
        + 'headRefOid,headRefName,baseRefName,additions,deletions,changedFiles,'
        + 'createdAt,updatedAt,comments,reviews,reviewRequests,commits,statusCheckRollup';
    const data = await ghJson(['pr', 'view', String(number), '--repo', repo, '--json', fields], { timeoutMs: 60_000 });
    if (!data) return null;

    const reviews = Array.isArray(data.reviews) ? data.reviews : [];
    const lastReview = reviews.length ? reviews[reviews.length - 1] : null;
    const commits = Array.isArray(data.commits) ? data.commits : [];
    const lastCommit = commits.length ? commits[commits.length - 1] : null;

    return {
        repo,
        number: data.number,
        title: data.title ?? '',
        url: data.url ?? '',
        state: data.state ?? '',
        draft: Boolean(data.isDraft),
        mergeable: data.mergeable ?? '',
        mergeState: data.mergeStateStatus ?? '',
        reviewDecision: data.reviewDecision || 'NONE',
        headRefOid: data.headRefOid ?? '',
        headRefName: data.headRefName ?? '',
        baseRefName: data.baseRefName ?? '',
        additions: data.additions ?? 0,
        deletions: data.deletions ?? 0,
        changedFiles: data.changedFiles ?? 0,
        createdAt: data.createdAt ?? '',
        updatedAt: data.updatedAt ?? '',
        commentCount: Array.isArray(data.comments) ? data.comments.length : 0,
        reviewCount: reviews.length,
        lastReview: lastReview ? {
            author: lastReview.author?.login ?? '',
            state: lastReview.state ?? '',
            submittedAt: lastReview.submittedAt ?? ''
        } : null,
        reviewRequests: Array.isArray(data.reviewRequests)
            ? data.reviewRequests.map((r) => r.login ?? r.name ?? '').filter(Boolean)
            : [],
        lastCommit: lastCommit ? {
            oid: lastCommit.oid ?? '',
            messageHeadline: lastCommit.messageHeadline ?? '',
            committedDate: lastCommit.committedDate ?? ''
        } : null,
        rollup: data.statusCheckRollup ?? []
    };
}

/**
 * 取某个 head commit 上**所有** workflow run —— 包括卡在 `action_required` 的那些。
 *
 * 这是本插件的关键补丁：`gh pr checks` 与 `statusCheckRollup` 都会漏掉
 * 「首次贡献者等待维护者点 Approve and run」的状态，用户看到的是
 * "no checks reported"，而实际上 11 个 workflow 正卡着等人点。
 */
export async function workflowRuns(repo, sha) {
    if (!sha) return { ok: true, runs: [] };
    const data = await ghJson(
        ['api', `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`],
        { timeoutMs: 60_000, allowFail: true }
    );
    if (!data || data.ok === false) {
        return { ok: false, error: data?.error ?? 'unknown', runs: [] };
    }
    const runs = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    return {
        ok: true,
        runs: runs.map((r) => ({
            name: r.name ?? '',
            status: r.status ?? '',
            conclusion: r.conclusion ?? '',
            event: r.event ?? '',
            url: r.html_url ?? ''
        }))
    };
}

/**
 * 汇总一组 workflow run 的结论分布，并单独挑出「卡住」和「失败」的那两种。
 *
 * 三种要分开数，因为处理方式完全不同：
 *   - `action_required` / `waiting` → 等人点批准（外部贡献者第一次提 PR 最常见）
 *   - `failure` / `timed_out` / `startup_failure` → 真的红了，得改代码
 *   - status≠completed → 还在跑，只能等
 *
 * ⚠️ `cancelled` 单独一档：被新 commit 顶掉的取消不算失败，把它算进 failed
 * 会让「刚推了一版」的 PR 看起来像红的。
 */
export function summarizeRuns(runs) {
    const byConclusion = {};
    let pending = 0;
    let actionRequired = 0;
    let failed = 0;
    let cancelled = 0;
    const blockedNames = [];
    const failedNames = [];
    for (const r of runs) {
        if (r.status !== 'completed') {
            pending += 1;
            continue;
        }
        const c = r.conclusion || 'unknown';
        byConclusion[c] = (byConclusion[c] ?? 0) + 1;
        if (c === 'action_required' || c === 'waiting') {
            actionRequired += 1;
            blockedNames.push(r.name);
        } else if (c === 'failure' || c === 'timed_out' || c === 'startup_failure') {
            failed += 1;
            failedNames.push(r.name);
        } else if (c === 'cancelled') {
            cancelled += 1;
        }
    }
    return { total: runs.length, pending, actionRequired, failed, cancelled, blockedNames, failedNames, byConclusion };
}

/** 从 run 列表里取出失败那几条的链接，用来给「去修」的具体入口。 */
export function failedRunUrls(runs) {
    return runs
        .filter((r) => r.status === 'completed'
            && ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion || ''))
        .map((r) => ({ name: r.name, url: r.url }))
        .filter((r) => r.url);
}

/** 从 run 列表里取出卡在等人批准的那几条的链接（有的话能直接点过去）。 */
export function blockedRunUrls(runs) {
    return runs
        .filter((r) => r.status === 'completed'
            && ['action_required', 'waiting'].includes(r.conclusion || ''))
        .map((r) => ({ name: r.name, url: r.url }))
        .filter((r) => r.url);
}
