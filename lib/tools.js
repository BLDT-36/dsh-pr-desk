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
    searchMyPrs, prDetail, workflowRuns, summarizeRuns, repoPermission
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
    if (pr.state === 'MERGED') return '已合并';
    if (pr.state === 'CLOSED') return '已关闭';
    if (pr.draft) return '草稿，没请人看';
    if (pr.mergeState === 'DIRTY') return '有冲突，得先 rebase';
    if (runSummary && runSummary.actionRequired > 0) {
        const head = `CI 等人批（${runSummary.actionRequired} 个：${runSummary.blockedNames.slice(0, 3).join('、')}${runSummary.blockedNames.length > 3 ? '…' : ''}）`;
        // 权限查不到时不要瞎猜「只能等」，宁可只说「等人批」。
        if (!permission) return head;
        return permission.canApprove ? `${head}，你能点` : `${head}，只能等维护者`;
    }
    if (runSummary && runSummary.pending > 0) return `CI 还在跑（${runSummary.pending} 个）`;
    if (pr.reviewDecision === 'CHANGES_REQUESTED') return '要求修改，等我动手';
    if (pr.reviewDecision === 'APPROVED') return '已批准，等人合并';
    if (pr.reviewDecision === 'REVIEW_REQUIRED') return '等人评审';
    return '没人理';
}

/** 把一条 PR 折成一行文字。 */
function renderPrLine(pr, runSummary, verbose, permission) {
    const parts = [];
    parts.push(`${pr.repo}#${pr.number}`);
    const blockage = blockageOf(pr, runSummary, permission);
    const stateBits = [];
    if (pr.state !== 'OPEN') stateBits.push(STATE_TEXT[pr.state] ?? pr.state);
    if (pr.reviewDecision && pr.reviewDecision !== 'NONE') stateBits.push(REVIEW_TEXT[pr.reviewDecision] ?? pr.reviewDecision);
    // mergeState 只在「没别的话可说」时补位；而且结论本身已经在讲 CI 时不再重复，
    // 否则会读出「[CI 未绿] CI 等人批」这种同一件事说两遍。
    if (pr.mergeState && stateBits.length === 0 && !/^CI /.test(blockage)) {
        stateBits.push(MERGE_STATE_TEXT[pr.mergeState] ?? pr.mergeState);
    }
    if (stateBits.length) parts.push(`[${stateBits.join(' · ')}]`);
    parts.push(blockage);
    // 还开着的 PR 才标「停了多少」——已合并/已关闭的时间没有行动意义。
    if (pr.state === 'OPEN') {
        const idle = idleText(pr.updatedAt);
        if (idle) parts.push(`· 停了 ${idle}`);
    }
    const line = parts.join(' ');
    if (!verbose) return line;

    const detail = [];
    detail.push(`    ${pr.title}`);
    const diff = `+${pr.additions} −${pr.deletions}，${pr.changedFiles} 文件`;
    detail.push(`    ${diff} · 评论 ${pr.commentCount} · 评审 ${pr.reviewCount}`);
    if (runSummary && runSummary.total > 0) {
        const dist = Object.entries(runSummary.byConclusion)
            .map(([k, n]) => `${k} ${n}`).join(' / ');
        detail.push(`    CI ${runSummary.total} 项：${dist}${runSummary.pending ? ` · 跑着 ${runSummary.pending}` : ''}`);
    } else {
        detail.push('    CI：没有检查项（可能没配 workflow，或还没触发）');
    }
    if (runSummary && runSummary.actionRequired > 0 && permission) {
        detail.push(permission.canApprove
            ? `    你在 ${pr.repo} 有写权限，可以直接去点 Approve and run`
            : `    你在 ${pr.repo} 只有读权限（${permissionLevelText(permission)}），点不了，得等维护者`);
    }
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
 * 深挖一条 PR：详情 + 该 head commit 上所有 workflow run。
 * 带 5 分钟缓存，避免在同一个看板上重复打 API。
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
    const value = { pr: detail, runs: runs.runs, summary, permission, runsError: runs.ok ? '' : runs.error };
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
            const lines = [];
            const errors = [];
            let blockedCount = 0;
            let canApproveCount = 0;
            let waitingReview = 0;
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
                if (info.summary && info.summary.actionRequired > 0) {
                    blockedCount += 1;
                    if (info.permission && info.permission.canApprove) canApproveCount += 1;
                } else if (info.pr.reviewDecision === 'REVIEW_REQUIRED' || info.pr.reviewDecision === 'NONE') waitingReview += 1;
                if (info.pr.state === 'MERGED') merged += 1;
                if (info.pr.state === 'OPEN') {
                    const t = Date.parse(info.pr.updatedAt);
                    if (Number.isFinite(t) && Date.now() - t > 3 * 24 * 3600_000) stale += 1;
                }
                lines.push(renderPrLine(info.pr, info.summary, verbose, info.permission));
            }

            const blockedNote = blockedCount
                ? (canApproveCount
                    ? `卡在「等人点批准」${blockedCount} 条（其中 ${canApproveCount} 条你能自己点）`
                    : `卡在「等人点批准」${blockedCount} 条（你的权限都点不了，得催维护者）`)
                : '卡在「等人点批准」0 条';
            const head = [
                `PR 看板 · ${state} · ${picked.length} 条`,
                `${blockedNote} · 等人评审 ${waitingReview} 条 · 已合并 ${merged} 条${stale ? ` · 停了 3 天以上 ${stale} 条` : ''}`,
                '（还开着的按「最久没动」排前面）',
                ''
            ].join('\n');

            const tail = errors.length ? '\n\n查询失败：\n' + errors.map((e) => '  - ' + e).join('\n') : '';
            const hint = repoFilter.length
                ? `\n\n关注范围：${repoFilter.join('、')}`
                : '\n\n关注列表为空，本次看的是全部 open PR。用 pr_desk_watch add 可以把常看的仓库存下来。';

            return {
                text: head + lines.join('\n') + tail + hint,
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
        state: { type: 'string' },
        mergeState: { type: 'string' },
        reviewDecision: { type: 'string' },
        canApprove: { type: 'boolean', description: '我在这仓库是否有写权限、能不能自己点「Approve and run」；查不到时为 null' },
        ci: { type: 'object', description: 'CI 汇总 {total,pending,actionRequired,blockedNames,byConclusion}' }
    }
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

            const { pr, summary, runs, runsError, permission } = info;
            const out = [];
            out.push(`${pr.repo}#${pr.number}  ${pr.title}`);
            out.push(`${pr.url}`);
            out.push('');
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
                out.push(`CI：${summary.total} 个 workflow`);
                const dist = Object.entries(summary.byConclusion).map(([k, n]) => `  ${k}: ${n}`).join('\n');
                out.push(dist);
                if (summary.pending) out.push(`  （还在跑：${summary.pending}）`);
                if (summary.actionRequired) {
                    out.push('');
                    out.push(`⚠️ ${summary.actionRequired} 个卡在「等人点批准」，这些在 PR 页面上不显示为失败：`);
                    for (const n of summary.blockedNames) out.push(`  - ${n}`);
                    if (permission && permission.canApprove) {
                        out.push(`   处理：你在 ${repo} 有写权限，可以直接在这条 PR 的 Actions 页点「Approve and run」。`);
                    } else if (permission) {
                        out.push(`   处理：你在 ${repo} 只有${permissionLevelText(permission)}权限，点不了 —— 得等维护者点「Approve and run」。`);
                        out.push('   （外部贡献者第一次提 PR 时 GitHub 强制这样，不是你配错了。）');
                    } else {
                        out.push('   处理：只有仓库维护者能点「Approve and run」。外部贡献者第一次提 PR 时 GitHub 强制这样。');
                        out.push('   （本次没查到你的权限级别，所以不确定你能不能点。）');
                    }
                }
            }
            return {
                text: out.join('\n'),
                state: pr.state,
                mergeState: pr.mergeState,
                reviewDecision: pr.reviewDecision,
                canApprove: permission ? permission.canApprove : null,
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
