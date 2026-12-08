/**
 * 三个工具的定义。契约放在一处，执行细节在 gh.js / store.js。
 *
 * ⚠️ 两条硬约束（跟着 dsh-comfyui-image 核对过的，不是猜的）：
 *   1. `parameters` 必须是**原始 JSON Schema**；DSH 只支持 JSON Schema 子集，
 *      `minimum` / `maximum` / `format` 这类会被直接拒绝 —— 范围写进 description。
 *   2. 工具对象是普通 JS 对象 `{ name, description, parameters, output, execute }`，
 *      不 import 任何 `@deepseek-ai/*` 类型。
 */
import {
    searchMyPrs, prDetail, workflowRuns, summarizeRuns, repoPermission,
    failedRunUrls, blockedRunUrls
} from './gh.js';
import {
    addWatch, removeWatch, listWatch, cacheGet, cacheSet, clearCache
} from './store.js';

/** 看板缓存时长：5 分钟。够快，又不至于每次都打十几个 API。 */
const STATUS_TTL = 5 * 60_000;

/* ─────────────────────── 文案工具 ─────────────────────── */

const STATE_TEXT = {
    OPEN: '开着',
    MERGED: '已合并',
    CLOSED: '已关闭',
    DRAFT: '草稿'
};

const REVIEW_TEXT = {
    APPROVED: '已批准',
    CHANGES_REQUESTED: '要求修改',
    REVIEW_REQUIRED: '等评审',
    NONE: ''
};

const MERGE_STATE_TEXT = {
    CLEAN: '可合并',
    BLOCKED: '被卡',
    UNSTABLE: 'CI 未绿',
    BEHIND: '落后主干',
    DIRTY: '有冲突',
    UNKNOWN: '状态未知',
    HAS_HOOKS: '钩子未过'
};

/** 把 ISO 时间翻成「停了多久」。看不出来返回空串（不要瞎猜）。 */
export function idleText(iso, now = Date.now()) {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const ms = now - t;
    if (ms < 0) return '';
    const min = ms / 60_000;
    if (min < 60) return `${Math.max(1, Math.round(min))} 分钟`;
    const hr = min / 60;
    if (hr < 24) return `${Math.round(hr)} 小时`;
    const day = hr / 24;
    if (day < 60) return `${Math.floor(day)} 天`;
    return `${Math.floor(day / 30)} 个月`;
}

/** 一行讲清「这条现在卡在哪」。判断顺序是有讲究的：先说最硬的阻断。 */
export function blockageOf(pr, runSummary, permission) {
    const d = diagnose(pr, { runSummary, permission });
    if (d.done) return d.doneReason;
    if (d.blockers.length) return d.blockers[0].text;
    // 没有阻断项 ≠ 没事：批准完了还等着人点合并按钮，这是最常见的一种「卡」。
    if (pr.reviewDecision === 'APPROVED') return '已批准，等人合并';
    if (pr.mergeState === 'CLEAN') return '没有阻断，可以直接合';
    return '没查出卡点';
}

/**
 * 一条 PR 的卡点诊断 —— 本插件的核心。
 *
 * 和 blockageOf 的根本区别：那个用 `return` 短路，只报**第一个**命中的原因，
 * 于是「有冲突 + CI 红 + 没人评审」只会说一条，用户照样不知道该干什么。
 * 这里把全部阻断都列出来，每条带三样东西：
 *
 *   owner  —— 谁该动手：me / maintainer / reviewer / ci / unknown
 *   fix    —— 我可以自己解决吗（true 才值得标「该你动」）
 *   action —— 下一步的具体动作（命令或链接，不是「请处理一下」这种废话）
 *
 * 返回的 verdict 是整条 PR 的裁决：done / me / others / wait。
 */
export function diagnose(pr, ctx = {}) {
    const {
        runSummary = null,
        permission = null,
        failedRuns = [],
        blockedRuns = [],
        now = Date.now()
    } = ctx;

    const blockers = [];

    // ── 已经结束的，没什么可诊断 ──
    if (pr.state === 'MERGED') {
        return { done: true, doneReason: '已合并', blockers: [], verdict: 'done', nextAction: '已经合了。', fixCount: 0, humanCount: 0 };
    }
    if (pr.state === 'CLOSED') {
        return { done: true, doneReason: '已关闭', blockers: [], verdict: 'done', nextAction: '已经关了。要重开就 `gh pr reopen`。', fixCount: 0, humanCount: 0 };
    }

    const base = pr.baseRefName || 'main';

    // ── 1. 冲突 / 落后（分支层面的问题，永远归我） ──
    if (pr.mergeState === 'DIRTY') {
        blockers.push({
            kind: 'conflict',
            text: '和主干有冲突，合不进去',
            owner: 'me',
            fix: true,
            action: `拉最新主干合进来：git fetch origin && git merge origin/${base}（有冲突就解，解完 push）`
        });
    } else if (pr.mergeState === 'BEHIND') {
        blockers.push({
            kind: 'behind',
            text: `落后 ${base}，得先更新分支`,
            owner: 'me',
            fix: true,
            action: `git fetch origin && git merge origin/${base} && git push`
        });
    }

    // ── 2. CI ──
    if (runSummary) {
        if (runSummary.actionRequired > 0) {
            const names = runSummary.blockedNames.slice(0, 3).join('、')
                + (runSummary.blockedNames.length > 3 ? `…（共 ${runSummary.actionRequired} 个）` : '');
            const can = permission ? permission.canApprove : null;
            // 「能不能自己点」必须写进 text：看板只显示这一行，写进 fix 就等于没写。
            const who = can === true ? '，你能点' : (can === false ? '，只能等维护者' : '');
            blockers.push({
                kind: 'ci_action_required',
                text: `CI 卡在等人点批准（${runSummary.actionRequired} 个：${names}）${who}`,
                // 权限查不到时归 unknown，别替用户断言「你点不了」
                owner: can === null ? 'unknown' : (can ? 'me' : 'maintainer'),
                fix: can === true,
                action: can === true
                    ? `你在 ${pr.repo} 有写权限，去 Actions 页点「Approve and run」${blockedRuns[0]?.url ? `：${blockedRuns[0].url}` : ''}`
                    : (can === false
                        ? `你在这仓库是${permissionLevelText(permission)}权限，点不了 —— 得找维护者点。外部贡献者第一次提 PR 时 GitHub 强制这样，不是你配错了。`
                        : '只有仓库维护者能点「Approve and run」（本次没查到你的权限级别）。')
            });
        }
        if (runSummary.failed > 0) {
            const names = runSummary.failedNames.slice(0, 3).join('、')
                + (runSummary.failedNames.length > 3 ? '…' : '');
            blockers.push({
                kind: 'ci_failing',
                text: `CI 红了（${runSummary.failed} 项：${names}）`,
                owner: 'me',
                fix: true,
                action: failedRuns[0]?.url ? `看日志：${failedRuns[0].url}` : '看 Actions 页的失败日志，改完再 push。'
            });
        }
        if (runSummary.pending > 0) {
            blockers.push({
                kind: 'ci_pending',
                text: `CI 还在跑（${runSummary.pending} 个）`,
                owner: 'ci',
                fix: false,
                action: '等它跑完再看。'
            });
        }
    }

    // ── 3. 评审 ──
    // 草稿不催评审 —— 草稿本来就不该请人看，这是设计意图不是卡点。
    if (!pr.draft) {
        if (pr.reviewDecision === 'CHANGES_REQUESTED') {
            const who = pr.lastReview?.author;
            blockers.push({
                kind: 'changes_requested',
                text: `要求修改${who ? `（${who}）` : ''}`,
                owner: 'me',
                fix: true,
                action: '看最新那条 review 要求改什么，改完 push 会自动重新触发评审。'
            });
        } else if (pr.reviewDecision === 'REVIEW_REQUIRED' || pr.reviewDecision === 'NONE') {
            const reqs = pr.reviewRequests ?? [];
            blockers.push({
                kind: 'no_review',
                text: reqs.length ? `等人评审（已请求 ${reqs.join('、')}）` : '没人评审（PR 上没指定 reviewer）',
                owner: 'reviewer',
                fix: false,
                action: reqs.length
                    ? `等 ${reqs.join('、')}。超过两天没动静可以在 PR 下留条评论提醒一下。`
                    : `这个仓库没给你自动分配 reviewer。去 PR 页面右侧 Reviewers 里点名，或者 @ 一下维护者。`
            });
        }
    } else {
        blockers.push({
            kind: 'draft',
            text: '还是草稿，没进入评审',
            owner: 'me',
            fix: true,
            action: '改完就点「Ready for review」，让它进入正式评审。'
        });
    }

    // ── 4. 上面都没命中但 mergeState 说卡着 —— 多半是分支保护规则 ──
    if (!blockers.length && pr.mergeState === 'BLOCKED') {
        blockers.push({
            kind: 'protected',
            text: '被分支保护规则挡着，但看不出具体缺哪条',
            owner: 'unknown',
            fix: false,
            action: '去仓库 Settings → Branches 看这条分支的保护规则（常见：要求 N 个批准、要求 CODEOWNERS 过、要求签名提交）。'
        });
    }
    if (!blockers.length && pr.mergeState === 'UNKNOWN') {
        blockers.push({
            kind: 'computing',
            text: 'GitHub 还在算能不能合',
            owner: 'ci',
            fix: false,
            action: '刚推送后 GitHub 要重算一遍，等十几秒再来。'
        });
    }
    if (!blockers.length && pr.mergeState === 'HAS_HOOKS') {
        blockers.push({
            kind: 'hooks',
            text: 'pre-receive 钩子没过',
            owner: 'maintainer',
            fix: false,
            action: '仓库侧的钩子拒绝了合并，得找维护者看钩子日志。'
        });
    }

    // ── 排序：能自己动手的排前面，其次是等人，最后是等 CI ──
    const rank = { me: 0, maintainer: 1, reviewer: 2, unknown: 3, ci: 4 };
    blockers.sort((a, b) => (rank[a.owner] ?? 9) - (rank[b.owner] ?? 9));

    const fixCount = blockers.filter((b) => b.fix).length;
    const humanCount = blockers.filter((b) => b.owner === 'maintainer' || b.owner === 'reviewer').length;

    let verdict;
    if (fixCount > 0) verdict = 'me';
    else if (humanCount > 0) verdict = 'others';
    else if (blockers.length) verdict = 'wait';
    else verdict = 'ok';

    const nextAction = blockers.length
        ? blockers[0].action
        : (pr.mergeState === 'CLEAN' ? '没有阻断，可以直接合。' : '没查出阻断项。');

    return { done: false, blockers, verdict, nextAction, fixCount, humanCount };
}

/** verdict 翻成一个短标记，让人扫一眼就知道这条要不要自己动。 */
const VERDICT_TAG = {
    me: '该你动',
    others: '等别人',
    wait: '等 CI',
    ok: '可合',
    done: ''
};

/** 把一条 PR 折成一行文字（+ verbose 时的明细）。 */
function renderPrLine(pr, diag, verbose, runSummary) {
    const parts = [`${pr.repo}#${pr.number}`];

    if (diag.done) {
        parts.push(`[${diag.doneReason}]`);
        parts.push(pr.title ? pr.title : '');
    } else {
        const tag = VERDICT_TAG[diag.verdict];
        if (tag) parts.push(`[${tag}]`);
        parts.push(diag.blockers.length
            ? diag.blockers.map((b) => b.text).join(' + ')
            : '没有阻断');
    }

    // 还开着的 PR 才标「停了多少」——已合并/已关闭的时间没有行动意义。
    if (pr.state === 'OPEN') {
        const idle = idleText(pr.updatedAt);
        if (idle) parts.push(`· 停了 ${idle}`);
    }
    const line = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ');
    if (!verbose) return line;

    const detail = [];
    if (pr.title && !diag.done) detail.push(`    ${pr.title}`);
    detail.push(`    +${pr.additions} −${pr.deletions}，${pr.changedFiles} 文件 · 评论 ${pr.commentCount} · 评审 ${pr.reviewCount}`);
    if (runSummary && runSummary.total > 0) {
        const dist = Object.entries(runSummary.byConclusion).map(([k, n]) => `${k} ${n}`).join(' / ');
        detail.push(`    CI ${runSummary.total} 项：${dist}`);
    } else {
        detail.push('    CI：没有检查项（可能没配 workflow，或还没触发）');
    }
    if (diag.nextAction && !diag.done) detail.push(`    下一步：${diag.nextAction}`);
    if (pr.lastReview) {
        detail.push(`    最近评审：${pr.lastReview.author} ${pr.lastReview.state} @ ${pr.lastReview.submittedAt}`);
    }
    if (pr.lastCommit) {
        detail.push(`    最近提交：${pr.lastCommit.oid.slice(0, 7)} ${pr.lastCommit.messageHeadline} @ ${pr.lastCommit.committedDate}`);
    }
    detail.push(`    ${pr.url}`);
    return line + '\n' + detail.join('\n');
}

/** 把权限对象说成人话。 */
export function permissionLevelText(p) {
    if (p.admin) return '管理员';
    if (p.maintain) return '维护';
    if (p.push) return '可推送';
    if (p.triage) return '可分类';
    return '只读';
}

/**
 * 深挖一条 PR：详情 + 该 head commit 上所有 workflow run + 卡点诊断。
 * 带 5 分钟缓存，避免在同一个看板上重复打 API。
 *
 * 诊断在这里一次算好并存进缓存，看板和单条深挖共用 —— 两处口径必须一致，
 * 否则会出现「看板说该你动、点进去说等别人」这种自相矛盾。
 */
async function inspectPr(repo, number, { refresh = false } = {}) {
    const key = `pr:${repo}#${number}`;
    if (!refresh) {
        const hit = await cacheGet(key, STATUS_TTL);
        if (hit) return hit;
    }
    const detail = await prDetail(repo, number);
    if (!detail) return null;
    const runs = await workflowRuns(repo, detail.headRefOid);
    const summary = runs.ok ? summarizeRuns(runs.runs) : null;
    const permission = await repoPermCached(repo, refresh);
    const failedRuns = runs.ok ? failedRunUrls(runs.runs) : [];
    const blockedRuns = runs.ok ? blockedRunUrls(runs.runs) : [];
    const diag = diagnose(detail, { runSummary: summary, permission, failedRuns, blockedRuns });
    const value = { pr: detail, runs: runs.runs, summary, permission, diag, runsError: runs.ok ? '' : runs.error };
    await cacheSet(key, value);
    return value;
}

/** 仓库权限比 PR 状态稳得多（人不会天天被加进仓库），缓存 1 小时。 */
const PERM_TTL = 60 * 60_000;

async function repoPermCached(repo, refresh = false) {
    const key = `perm:${repo}`;
    if (!refresh) {
        const hit = await cacheGet(key, PERM_TTL);
        if (hit !== undefined && hit !== null) return hit;
    }
    const perm = await repoPermission(repo);
    if (perm) await cacheSet(key, perm);
    return perm;
}

/* ─────────────────────── 工具 1：看板 ─────────────────────── */

export const STATUS_TOOL_NAME = 'pr_desk_status';

const STATUS_DESCRIPTION = [
    '跨仓库拉一张「我提的 PR 现在都卡在哪」的看板。',
    '',
    '比手敲 gh 强的地方（都是实测踩出来的）：',
    '  - `gh pr view --json statusCheckRollup` 看不到卡在 action_required 的 workflow ——',
    '    首次给某仓库提 PR 时，11 个 workflow 会静默等人点「Approve and run」，',
    '    gh 只会说 no checks reported，看起来像「没配 CI」。本工具会额外查 actions/runs，',
    '    把「等人点批准」和「还没跑」区分开。',
    '  - 一次调用把多个仓库的 PR 汇总成一张表，不用挨个 repo 手查。',
    '',
    '默认只看关注列表里的仓库；给 repos 则临时看这几个；都不给就看我的全部 open PR。',
    '结果缓存 5 分钟，refresh=true 强制重查。'
].join('\n');

const STATUS_SCHEMA = {
    type: 'object',
    properties: {
        repos: {
            type: 'array',
            items: { type: 'string' },
            description: '只看这些仓库（owner/repo）。不传则用关注列表；关注列表也空就看全部。'
        },
        state: {
            type: 'string',
            enum: ['open', 'closed', 'merged', 'all'],
            description: 'PR 状态过滤，默认 open。'
        },
        limit: {
            type: 'number',
            description: '最多看多少条，默认 30（1～100）。'
        },
        refresh: {
            type: 'boolean',
            description: 'true = 跳过 5 分钟缓存，重新查一遍。'
        },
        verbose: {
            type: 'boolean',
            description: 'true = 每条多给几行（diff 规模、CI 分布、最近评审/提交）。默认 false 只要一行结论。'
        }
    }
};

const STATUS_OUTPUT_SCHEMA = {
    type: 'object',
    properties: {
        text: { type: 'string', description: '给人看的报表正文' },
        count: { type: 'number', description: '本次覆盖的 PR 条数' },
        pulledAt: { type: 'string', description: '数据抓取时间（ISO）' }
    }
};

export function createStatusTool() {
    return {
        name: STATUS_TOOL_NAME,
        description: STATUS_DESCRIPTION,
        parameters: STATUS_SCHEMA,
        output: {
            schema: STATUS_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }]
        },
        async execute(args = {}) {
            const limit = Math.min(Math.max(Number(args.limit ?? 30) || 30, 1), 100);
            const refresh = Boolean(args.refresh);
            const verbose = Boolean(args.verbose);
            const state = args.state || 'open';

            const watch = await listWatch();
            const repoFilter = Array.isArray(args.repos) && args.repos.length
                ? args.repos.map((r) => String(r).trim()).filter(Boolean)
                : (watch.length ? [...new Set(watch.map((w) => w.repo))] : []);

            const candidates = await searchMyPrs({ state, limit: 100 });
            if (!candidates.length) {
                return { text: '没有查到任何 PR。先确认 gh 已登录（`gh auth login`），再看 author 是否就是当前账号。', count: 0, pulledAt: new Date().toISOString() };
            }

            const scoped = repoFilter.length
                ? candidates.filter((c) => repoFilter.includes(c.repo))
                : candidates;

            if (!scoped.length) {
                return {
                    text: `关注列表里的仓库没有任何 ${state} 状态的 PR。\n关注：${repoFilter.join('、')}\n用 pr_desk_watch 可以改关注列表；或者传 repos 参数临时看别的仓库。`,
                    count: 0,
                    pulledAt: new Date().toISOString()
                };
            }

            // 先排再截：还开着的按「最久没动」排在前面，已合并/已关闭沉底。
            // 这样 limit 截掉的是最不需要看的那几条，而不是搜索接口随手给的顺序。
            const ordered = [...scoped].sort((a, b) => {
                const aOpen = a.state === 'OPEN' ? 0 : 1;
                const bOpen = b.state === 'OPEN' ? 0 : 1;
                if (aOpen !== bOpen) return aOpen - bOpen;
                return String(a.updatedAt ?? '').localeCompare(String(b.updatedAt ?? ''));
            });
            const picked = ordered.slice(0, limit);
            const buckets = { me: [], others: [], wait: [], ok: [], done: [] };
            const errors = [];
            let blockedCount = 0;
            let canApproveCount = 0;
            let merged = 0;
            let stale = 0;

            for (const item of picked) {
                let info = null;
                try {
                    info = await inspectPr(item.repo, item.number, { refresh });
                } catch (e) {
                    errors.push(`${item.repo}#${item.number} 查询失败：${e.message}`);
                    continue;
                }
                if (!info) {
                    errors.push(`${item.repo}#${item.number} 返回空`);
                    continue;
                }
                const d = info.diag;
                if (info.summary && info.summary.actionRequired > 0) {
                    blockedCount += 1;
                    if (info.permission && info.permission.canApprove) canApproveCount += 1;
                }
                if (info.pr.state === 'MERGED') merged += 1;
                if (info.pr.state === 'OPEN') {
                    const t = Date.parse(info.pr.updatedAt);
                    if (Number.isFinite(t) && Date.now() - t > 3 * 24 * 3600_000) stale += 1;
                }
                const line = renderPrLine(info.pr, d, verbose, info.summary);
                const key = d.done ? 'done' : d.verdict;
                (buckets[key] ?? buckets.wait).push(line);
            }

            // 按「谁该动」分组，而不是按接口返回顺序平铺 —— 平铺的列表看不出先做哪个。
            const SECTIONS = [
                ['me', '该你动'],
                ['others', '等别人'],
                ['wait', '等 CI / 等重算'],
                ['ok', '没有阻断'],
                ['done', '已结束']
            ];
            const bodyParts = [];
            for (const [key, title] of SECTIONS) {
                const arr = buckets[key];
                if (!arr.length) continue;
                bodyParts.push(`── ${title}（${arr.length}）`);
                bodyParts.push(...arr);
                bodyParts.push('');
            }

            const blockedNote = blockedCount
                ? (canApproveCount
                    ? `卡在「等人点批准」${blockedCount} 条（其中 ${canApproveCount} 条你能自己点）`
                    : `卡在「等人点批准」${blockedCount} 条（你的权限都点不了，得催维护者）`)
                : '';
            const headLines = [
                `PR 卡点看板 · ${state} · ${picked.length} 条`,
                [
                    `该你动 ${buckets.me.length}`,
                    `等别人 ${buckets.others.length}`,
                    `等 CI ${buckets.wait.length}`,
                    `可合 ${buckets.ok.length}`,
                    `已结束 ${buckets.done.length}`
                ].filter((s) => !/ 0$/.test(s)).join(' · ')
            ];
            if (blockedNote) headLines.push(blockedNote);
            if (stale) headLines.push(`停了 3 天以上 ${stale} 条`);
            headLines.push('（按「该谁动」分组，同组内最久没动的在前）');
            const head = headLines.join('\n') + '\n\n';

            const tail = errors.length ? '\n查询失败：\n' + errors.map((e) => '  - ' + e).join('\n') : '';
            const hint = repoFilter.length
                ? `\n关注范围：${repoFilter.join('、')}`
                : '\n关注列表为空，本次看的是全部 open PR。用 pr_desk_watch add 可以把常看的仓库存下来。';

            return {
                text: head + bodyParts.join('\n') + tail + hint,
                count: picked.length,
                pulledAt: new Date().toISOString()
            };
        }
    };
}

/* ─────────────────────── 工具 2：单条深挖 ─────────────────────── */

export const PR_TOOL_NAME = 'pr_desk_pr';

const PR_DESCRIPTION = [
    '看一条 PR 的全部细节：合并状态、评审决定、CI 每一项的结论、最近提交。',
    '',
    '比 gh 多的那一块：会把 head commit 上的**所有 workflow run** 列出来，',
    '包括 conclusion=action_required 的 —— 那种运行在 PR 页面上不显示为「失败」，',
    '只显示为一个需要维护者点的按钮，用 gh 查是查不到的。',
    '',
    'repo 可以给 owner/repo，也可以只给仓库名（会去关注列表里匹配）。'
].join('\n');

const PR_SCHEMA = {
    type: 'object',
    properties: {
        repo: { type: 'string', description: 'owner/repo，或只给仓库名（如 dsh-purge）。' },
        number: { type: 'number', description: 'PR 编号。' },
        refresh: { type: 'boolean', description: 'true = 跳过缓存重查。' }
    },
    required: ['repo', 'number']
};

const PR_OUTPUT_SCHEMA = {
    type: 'object',
    properties: {
        text: { type: 'string' },
        // 这三个都可能为 null（PR 没有 review 流程 / 没跑过 CI），所以用 oneOf 而不是裸 string。
        state: { type: 'string' },
        mergeState: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        reviewDecision: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        // ⚠️ 查不到权限时值是 null，所以不能只写 boolean —— 否则输出校验会把 null 判成类型错误。
        canApprove: {
            oneOf: [{ type: 'boolean' }, { type: 'null' }],
            description: '我在这仓库是否有写权限、能不能自己点「Approve and run」；查不到时为 null',
        },
        verdict: { type: 'string', description: "'done'=已合并或已关闭 / 'me'=有我能修的 / 'others'=只能等别人 / 'wait'=等 CI 跑完 / 'ok'=没有阻断" },
        nextAction: { type: 'string', description: '最该做的下一步；没有阻断时是合并命令或空' },
        blockers: {
            type: 'array',
            description: '全部阻断项，已按「谁该动手」排序（我能修的在前）',
            items: {
                type: 'object',
                properties: {
                    kind: { type: 'string' },
                    text: { type: 'string' },
                    owner: { type: 'string', description: 'me / maintainer / reviewer / ci / unknown' },
                    fix: { type: 'string' }
                }
            }
        },
        ci: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
            description: 'CI 汇总 {total,pending,actionRequired,failed,blockedNames,failedNames,byConclusion}；没跑过 CI 时为 null',
        }
    }
};

/** blocker 的 owner 翻成人话 —— 「等别人」其实分好几种，催错人等于没催。 */
const OWNER_TEXT = {
    me: '我能修',
    maintainer: '等维护者',
    reviewer: '等评审人',
    ci: '等 CI',
    unknown: '原因不明'
};

export function createPrTool() {
    return {
        name: PR_TOOL_NAME,
        description: PR_DESCRIPTION,
        parameters: PR_SCHEMA,
        output: {
            schema: PR_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }]
        },
        async execute(args = {}) {
            let repo = String(args.repo ?? '').trim();
            const number = Number(args.number);
            if (!repo || !Number.isFinite(number)) {
                throw new Error('参数不全：需要 repo（owner/repo）与 number（PR 编号）。');
            }
            if (!repo.includes('/')) {
                const watch = await listWatch();
                const hit = watch.find((w) => w.repo.split('/')[1] === repo);
                if (!hit) {
                    throw new Error(`仓库名 "${repo}" 不在关注列表里，也没带 owner。请写全 owner/repo。`);
                }
                repo = hit.repo;
            }

            const info = await inspectPr(repo, number, { refresh: Boolean(args.refresh) });
            if (!info) throw new Error(`${repo}#${number} 查不到（不存在，或 token 没有该仓库权限）。`);

            const { pr, summary, runs, runsError, permission, diag: d } = info;
            const out = [];

            // 第一行就给结论：这条是「该你动」还是「等别人」。
            const tag = d.done ? d.doneReason : VERDICT_TAG[d.verdict];
            out.push(`${pr.repo}#${pr.number}${tag ? `  [${tag}]` : ''}  ${pr.title}`);
            out.push(pr.url);
            out.push('');

            // ── 卡在哪：先讲原因，再讲明细 —— 看这条 PR 的人第一个问题就是「为什么还没合」。
            if (d.blockers.length) {
                const mine = d.blockers.filter((b) => b.owner === 'me').length;
                out.push(`卡在哪（${d.blockers.length} 项${mine ? `，其中 ${mine} 项你能自己修` : ''}）`);
                d.blockers.forEach((b, i) => {
                    out.push(`${i + 1}. [${OWNER_TEXT[b.owner] ?? b.owner}] ${b.text}`);
                    if (b.fix) out.push(`   ${b.fix}`);
                });
            } else if (d.done) {
                out.push(`这条已经结束了，不用再管。`);
            } else {
                out.push('卡在哪：没有阻断项。');
            }
            if (d.nextAction && !d.done) {
                out.push('');
                out.push('下一步');
                out.push(`  ${d.nextAction}`);
            }

            // ── 明细
            out.push('');
            out.push('── 明细 ──');
            out.push(`状态：${STATE_TEXT[pr.state] ?? pr.state}${pr.draft ? ' · 草稿' : ''}`);
            out.push(`合并：${(MERGE_STATE_TEXT[pr.mergeState] ?? pr.mergeState) || '—'}（mergeable=${pr.mergeable || '—'}）`);
            out.push(`评审：${REVIEW_TEXT[pr.reviewDecision] ?? pr.reviewDecision}${pr.reviewRequests.length ? `，等 ${pr.reviewRequests.join('、')}` : ''}`);
            out.push(`改动：+${pr.additions} −${pr.deletions}，${pr.changedFiles} 文件 · ${pr.headRefName} → ${pr.baseRefName}`);
            out.push(`时间：建于 ${pr.createdAt}，最后更新 ${pr.updatedAt}`);
            if (pr.lastReview) {
                out.push(`最近评审：${pr.lastReview.author} ${pr.lastReview.state} @ ${pr.lastReview.submittedAt}`);
            }
            if (pr.lastCommit) {
                out.push(`最近提交：${pr.lastCommit.oid.slice(0, 7)} ${pr.lastCommit.messageHeadline} @ ${pr.lastCommit.committedDate}`);
            }
            out.push('');
            if (runsError) {
                out.push(`CI：查 workflow 失败 —— ${runsError}`);
            } else if (!summary || summary.total === 0) {
                out.push('CI：这个 commit 上没有任何 workflow run（可能仓库没配 CI，或还没触发）。');
            } else {
                const dist = Object.entries(summary.byConclusion).map(([k, n]) => `${k} ${n}`).join(' / ');
                out.push(`CI：${summary.total} 个 workflow —— ${dist}`);
                if (summary.pending) out.push(`  （还在跑：${summary.pending}）`);
                if (summary.failedNames.length) {
                    out.push(`  失败的：${summary.failedNames.join('、')}`);
                }
                if (summary.actionRequired) {
                    out.push(`  卡在「等人点批准」：${summary.blockedNames.join('、')}`);
                    out.push('  （这一档在 PR 页面上不显示为失败，看起来像「没配 CI」，只有查 actions/runs 才看得见。）');
                }
            }

            return {
                text: out.join('\n'),
                state: pr.state,
                mergeState: pr.mergeState,
                reviewDecision: pr.reviewDecision,
                canApprove: permission ? permission.canApprove : null,
                verdict: d.verdict,
                nextAction: d.nextAction,
                blockers: d.blockers.map((b) => ({ kind: b.kind, text: b.text, owner: b.owner, fix: b.fix })),
                ci: summary ?? null
            };
        }
    };
}

/* ─────────────────────── 工具 3：关注列表 ─────────────────────── */

export const WATCH_TOOL_NAME = 'pr_desk_watch';

const WATCH_DESCRIPTION = [
    '管理 PR 看板的关注列表（存本机 ~/.dsh-pr-desk/state.json，跨会话保留）。',
    '',
    'action：',
    '  list   看当前关注了什么',
    '  add    加仓库或单条 PR（owner/repo 或 owner/repo#123）',
    '  remove 去掉',
    '  clear  清空缓存（关注列表保留，用于强制重新抓数据）'
].join('\n');

const WATCH_SCHEMA = {
    type: 'object',
    properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove', 'clear'] },
        items: {
            type: 'array',
            items: { type: 'string' },
            description: 'add / remove 时用：owner/repo 或 owner/repo#123，可多条。'
        }
    },
    required: ['action']
};

const WATCH_OUTPUT_SCHEMA = {
    type: 'object',
    properties: {
        text: { type: 'string' },
        watch: { type: 'array', items: { type: 'object' } }
    }
};

export function createWatchTool() {
    return {
        name: WATCH_TOOL_NAME,
        description: WATCH_DESCRIPTION,
        parameters: WATCH_SCHEMA,
        output: {
            schema: WATCH_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }]
        },
        async execute(args = {}) {
            const action = String(args.action ?? '').trim();
            const items = Array.isArray(args.items) ? args.items.map(String) : [];
            if (action === 'list') {
                const watch = await listWatch();
                if (!watch.length) return { text: '关注列表是空的。加一个试试：action=add, items=["owner/repo"]。', watch };
                const lines = watch.map((w) => w.number ? `  ${w.repo}#${w.number}` : `  ${w.repo}`);
                return { text: `关注 ${watch.length} 项：\n${lines.join('\n')}`, watch };
            }
            if (action === 'add') {
                if (!items.length) throw new Error('add 需要 items，例如 ["owner/repo"]。');
                const { added, total } = await addWatch(items);
                const lines = added.map((a) => a.number ? `  + ${a.repo}#${a.number}` : `  + ${a.repo}`);
                return {
                    text: added.length ? `加了 ${added.length} 项（共 ${total}）：\n${lines.join('\n')}` : `这些已经在列表里了（共 ${total}）。`,
                    watch: await listWatch()
                };
            }
            if (action === 'remove') {
                if (!items.length) throw new Error('remove 需要 items。');
                const { removed, total } = await removeWatch(items);
                return { text: `去掉 ${removed} 项（剩 ${total}）。`, watch: await listWatch() };
            }
            if (action === 'clear') {
                await clearCache();
                return { text: '缓存清了。下次查询会重新抓。', watch: await listWatch() };
            }
            throw new Error(`不认识的 action：${action}。可选 list / add / remove / clear。`);
        }
    };
}
