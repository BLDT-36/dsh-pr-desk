/**
 * 不启动 DSH，用一个假 ctx 跑一遍 apply()。
 *
 * 这一步单独做，是因为「工具能跑」和「插件能装上」是两件事：
 * smoke.mjs 证明了前者，这里证明后者 —— apply() 必须能拿到 tools 服务、
 * 三个 register() 都不抛、注解形状符合 DSH 的期望。
 */

import { apply, name, inject } from '../lib/index.js';

const ok = (s) => `\x1b[32m✓\x1b[0m ${s}`;
const bad = (s) => `\x1b[31m✗\x1b[0m ${s}`;
let failures = 0;
const check = (n, c, extra = '') => {
    if (c) console.log(ok(n));
    else { failures += 1; console.log(bad(n + (extra ? ` —— ${extra}` : ''))); }
};

console.log('── 导出 ──');
check('name = dsh-pr-desk', name === 'dsh-pr-desk', name);
check("inject 含 'tools'", Array.isArray(inject) && inject.includes('tools'), JSON.stringify(inject));
check('apply 是函数', typeof apply === 'function');

console.log('\n── 假 ctx：拿不到 tools 时不能崩 ──');
{
    const warns = [];
    const orig = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    let threw = null;
    try { apply({}, {}); } catch (e) { threw = e; }
    console.warn = orig;
    check('不抛异常', threw === null, threw?.message);
    check('打了一条 warn', warns.length === 1, warns.join(' | '));
}

console.log('\n── 假 ctx：正常路径 ──');
{
    const registered = [];
    const fakeTools = { register: (t) => registered.push(t) };
    const ctx = { reflect: { get: (k, required) => (k === 'tools' ? (required === false ? fakeTools : fakeTools) : undefined) } };

    const logs = [];
    const origLog = console.log;
    // apply 内部会 console.log 一行摘要，这里吞掉免得混进断言输出
    const origConsoleLog = console.log;
    const realLog = console.log;
    let out = [];
    console.log = (...a) => out.push(a.join(' '));

    let threw = null;
    try { apply(ctx, {}); } catch (e) { threw = e; }
    console.log = realLog;

    check('apply 不抛', threw === null, threw?.message);
    check('注册了 3 个工具', registered.length === 3, `实际 ${registered.length}`);
    const names = registered.map((t) => t.name);
    check('工具名对得上', names.join(',') === 'pr_desk_status,pr_desk_pr,pr_desk_watch', names.join(','));

    // DSH 对工具对象的硬要求
    for (const t of registered) {
        check(`${t.name}: parameters.type = object`, t.parameters?.type === 'object');
        check(`${t.name}: 有 output.schema`, Boolean(t.output?.schema));
        check(`${t.name}: output.render 是函数`, typeof t.output?.render === 'function');
        check(`${t.name}: execute 是函数`, typeof t.execute === 'function');
        const json = JSON.stringify(t.parameters);
        check(`${t.name}: 不含 minimum/maximum/format（DSH 只支持子集）`,
            !/"minimum"|"maximum"|"format"/.test(json));
        // render 要能吃一个假返回值且不炸
        let rendered = null;
        try { rendered = t.output.render({}, { text: 'x' }); } catch (e) { rendered = e.message; }
        check(`${t.name}: render 能返回 [{type:'text',text}]`,
            Array.isArray(rendered) && rendered[0]?.type === 'text' && rendered[0]?.text === 'x');
    }

    check('启动日志里带了版本与工具名', out.some((l) => l.includes('dsh-pr-desk') && l.includes('pr_desk_status')), out.join(' | '));
}

console.log('\n── register 抛异常时只丢那一个，不拖垮整体 ──');
{
    let n = 0;
    const fakeTools = {
        register: () => { n += 1; if (n === 2) throw new Error('模拟第二个注册失败'); }
    };
    const ctx = { reflect: { get: () => fakeTools } };
    const warns = [];
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (...a) => warns.push(a.join(' '));
    console.log = () => {};
    let threw = null;
    try { apply(ctx, {}); } catch (e) { threw = e; }
    console.warn = origWarn;
    console.log = origLog;
    check('apply 仍然不抛', threw === null, threw?.message);
    check('尝试了 3 次 register', n === 3, `实际 ${n}`);
    check('打了一条失败 warn', warns.some((w) => w.includes('注册 pr_desk_pr 失败')), warns.join(' | '));
}

console.log('\n── 纯函数：state 归一与过滤（不联网） ──');
{
    const { normalizeSearchRow, normalizeSearchRows } = await import('../lib/gh.js');

    // gh search prs 给的是小写，gh pr view 给的是大写 —— 混用过一次，钉死。
    const lower = normalizeSearchRow({ repository: { nameWithOwner: 'a/b' }, number: 1, state: 'merged' });
    check('search 的小写 merged 被归一成大写', lower.state === 'MERGED', lower.state);
    const upper = normalizeSearchRow({ repository: { nameWithOwner: 'a/b' }, number: 2, state: 'OPEN' });
    check('已经是大写的原样保留', upper.state === 'OPEN', upper.state);
    check('缺 state 时给空串而不是 undefined', normalizeSearchRow({ repository: { nameWithOwner: 'a/b' }, number: 3 }).state === '');

    const rows = [
        { repository: { nameWithOwner: 'a/b' }, number: 1, state: 'open' },
        { repository: { nameWithOwner: 'a/b' }, number: 2, state: 'merged' },
        { repository: { nameWithOwner: 'a/b' }, number: 3, state: 'closed' },
        { number: 4, state: 'open' }                    // 没有 repo，应被丢弃
    ];
    check('state=closed 滤掉 merged', normalizeSearchRows(rows, 'closed').map((r) => r.number).join(',') === '1,3');
    check('state=merged 只留 merged', normalizeSearchRows(rows, 'merged').map((r) => r.number).join(',') === '2');
    check('state=all 三条全留', normalizeSearchRows(rows, 'all').length === 3);
    check('没有 repo 的行被丢弃', !normalizeSearchRows(rows, 'all').some((r) => r.number === 4));
    check('rows 不是数组时返回空数组', Array.isArray(normalizeSearchRows(null, 'open')) && normalizeSearchRows(null, 'open').length === 0);
}

console.log('\n── 纯函数：idleText ──');
{
    const { idleText } = await import('../lib/tools.js');
    const now = Date.parse('2026-12-07T12:00:00Z');
    const at = (iso) => idleText(iso, now);

    check('30 分钟', at('2026-12-07T11:30:00Z') === '30 分钟', at('2026-12-07T11:30:00Z'));
    check('5 小时', at('2026-12-07T07:00:00Z') === '5 小时', at('2026-12-07T07:00:00Z'));
    check('3 天', at('2026-12-04T12:00:00Z') === '3 天', at('2026-12-04T12:00:00Z'));
    check('2 个月', at('2026-10-01T12:00:00Z') === '2 个月', at('2026-10-01T12:00:00Z'));
    check('空串给空串', at('') === '');
    check('非法时间给空串', at('不是时间') === '');
    check('未来时间给空串（不写负数）', at('2026-12-09T12:00:00Z') === '');
}

console.log('\n── 纯函数：blockageOf 与权限话术 ──');
{
    const { blockageOf, permissionLevelText } = await import('../lib/tools.js');
    const openPr = { state: 'OPEN', draft: false, mergeState: 'CLEAN', reviewDecision: 'NONE' };
    const blocked = { actionRequired: 2, pending: 0, blockedNames: ['CI', 'Lint'] };

    const withWrite = blockageOf(openPr, blocked, { canApprove: true, admin: false, maintain: false, push: true, pull: true, triage: false });
    check('有写权限 → 说「你能点」', withWrite.includes('你能点'), withWrite);

    const readOnly = blockageOf(openPr, blocked, { canApprove: false, admin: false, maintain: false, push: false, pull: true, triage: false });
    check('只读 → 说「只能等维护者」', readOnly.includes('只能等维护者'), readOnly);

    // 权限查不到时不许瞎猜，宁可只说「等人批」。
    // 这里把评审因素摘掉（直接给 APPROVED），只留 CI 一个变量，免得被「没人评审」抢了首位。
    const ciOnly = { ...openPr, reviewDecision: 'APPROVED' };
    const unknown = blockageOf(ciOnly, blocked, null);
    check('权限未知 → 不加「你能点/只能等」', !unknown.includes('你能点') && !unknown.includes('只能等'), unknown);
    check('权限未知 → 仍然说「等人点批准」', unknown.includes('等人点批准'), unknown);

    check('多层权限各说各话', permissionLevelText({ admin: true }) === '管理员'
        && permissionLevelText({ maintain: true }) === '维护'
        && permissionLevelText({ push: true }) === '可推送'
        && permissionLevelText({ triage: true }) === '可分类'
        && permissionLevelText({}) === '只读');
}

console.log('\n── 纯函数：diagnose（卡点诊断，本插件的核心） ──');
{
    const { diagnose } = await import('../lib/tools.js');

    /** 造一条默认「干净、等人评审」的 PR，再按需覆盖字段。 */
    const mk = (over = {}) => ({
        repo: 'o/r', number: 1, title: 't', state: 'OPEN', draft: false,
        mergeState: 'CLEAN', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
        baseRefName: 'main', reviewRequests: [], lastReview: null,
        ...over
    });
    const writePerm = { admin: false, maintain: false, push: true, pull: true, triage: false, canApprove: true };
    const readPerm = { admin: false, maintain: false, push: false, pull: true, triage: false, canApprove: false };
    const kinds = (d) => d.blockers.map((b) => b.kind);

    // 结束态：不该再报任何阻断，也不该催人干活
    const merged = diagnose(mk({ state: 'MERGED' }));
    check('已合并 → done 且无阻断', merged.done === true && merged.blockers.length === 0, JSON.stringify(kinds(merged)));
    check('已合并 → doneReason 是「已合并」', merged.doneReason === '已合并', merged.doneReason);
    check('已关闭 → done', diagnose(mk({ state: 'CLOSED' })).done === true);

    // 单条卡点：每种都要命中对的 kind 和 owner
    const dirty = diagnose(mk({ mergeState: 'DIRTY' }));
    check('冲突 → kind=conflict，owner=me', kinds(dirty)[0] === 'conflict' && dirty.blockers[0].owner === 'me', JSON.stringify(dirty.blockers[0]));
    check('冲突 → verdict=me', dirty.verdict === 'me', dirty.verdict);
    check('冲突 → 给了具体命令', /git (merge|rebase)/.test(dirty.nextAction), dirty.nextAction);

    const behind = diagnose(mk({ mergeState: 'BEHIND' }));
    check('落后 → kind=behind，owner=me', kinds(behind)[0] === 'behind' && behind.blockers[0].owner === 'me', JSON.stringify(kinds(behind)));

    const failing = diagnose(mk(), { runSummary: { total: 2, failed: 1, pending: 0, actionRequired: 0, failedNames: ['CI'], blockedNames: [] }, failedRuns: [{ name: 'CI', url: 'https://x' }] });
    check('CI 红 → kind=ci_failing，owner=me', kinds(failing)[0] === 'ci_failing' && failing.blockers[0].owner === 'me', JSON.stringify(kinds(failing)));
    check('CI 红 → nextAction 带日志链接', failing.nextAction.includes('https://x'), failing.nextAction);

    const pending = diagnose(mk(), { runSummary: { total: 2, failed: 0, pending: 1, actionRequired: 0, failedNames: [], blockedNames: [] } });
    check('CI 还在跑 → owner=ci', kinds(pending)[0] === 'ci_pending' && pending.blockers[0].owner === 'ci', JSON.stringify(kinds(pending)));
    check('CI 还在跑 → verdict=wait（不是该你动）', pending.verdict === 'wait', pending.verdict);

    // 权限是「我能自己点」的判据 —— 同一个卡点，权限不同结论必须不同
    const blocked2 = { total: 2, failed: 0, pending: 0, actionRequired: 2, failedNames: [], blockedNames: ['CI', 'Lint'] };
    const canPoint = diagnose(mk(), { runSummary: blocked2, permission: writePerm });
    check('有写权限 + action_required → owner=me', canPoint.blockers[0].owner === 'me', canPoint.blockers[0].owner);
    check('有写权限 → 文案说「你能点」', canPoint.blockers[0].text.includes('你能点'), canPoint.blockers[0].text);
    const cantPoint = diagnose(mk(), { runSummary: blocked2, permission: readPerm });
    check('只读 + action_required → owner=maintainer', cantPoint.blockers[0].owner === 'maintainer', cantPoint.blockers[0].owner);
    check('只读 → 文案说「只能等维护者」', cantPoint.blockers[0].text.includes('只能等维护者'), cantPoint.blockers[0].text);
    const noPerm = diagnose(mk(), { runSummary: blocked2, permission: null });
    check('权限查不到 → owner=unknown（不替用户断言）', noPerm.blockers[0].owner === 'unknown', noPerm.blockers[0].owner);

    // 评审三态
    const changes = diagnose(mk({ reviewDecision: 'CHANGES_REQUESTED', lastReview: { author: 'alice', state: 'CHANGES_REQUESTED' } }));
    check('要求修改 → owner=me', kinds(changes)[0] === 'changes_requested' && changes.blockers[0].owner === 'me', JSON.stringify(kinds(changes)));
    check('要求修改 → 文案带评审人', changes.blockers[0].text.includes('alice'), changes.blockers[0].text);

    const needReview = diagnose(mk({ reviewDecision: 'REVIEW_REQUIRED', reviewRequests: ['bob'] }));
    check('等评审 → owner=reviewer', kinds(needReview)[0] === 'no_review' && needReview.blockers[0].owner === 'reviewer', JSON.stringify(kinds(needReview)));
    check('等评审 → verdict=others', needReview.verdict === 'others', needReview.verdict);
    check('等评审 → 文案点名是谁', needReview.blockers[0].text.includes('bob'), needReview.blockers[0].text);

    // 草稿：不催评审，但也不是没事
    const draft = diagnose(mk({ draft: true, reviewDecision: 'NONE' }));
    check('草稿 → kind=draft，不报 no_review', kinds(draft).length === 1 && kinds(draft)[0] === 'draft', JSON.stringify(kinds(draft)));

    // 兜底三态：没有别的线索时，mergeState 自己就是答案
    const protectedPr = diagnose(mk({ mergeState: 'BLOCKED' }));
    check('BLOCKED 无其他线索 → kind=protected', kinds(protectedPr)[0] === 'protected', JSON.stringify(kinds(protectedPr)));
    const computing = diagnose(mk({ mergeState: 'UNKNOWN' }));
    check('UNKNOWN → kind=computing', kinds(computing)[0] === 'computing', JSON.stringify(kinds(computing)));
    const hooks = diagnose(mk({ mergeState: 'HAS_HOOKS' }));
    check('HAS_HOOKS → kind=hooks，owner=maintainer', kinds(hooks)[0] === 'hooks' && hooks.blockers[0].owner === 'maintainer', JSON.stringify(kinds(hooks)));

    // 全干净
    const clean = diagnose(mk());
    check('干净 + 已批准 → 无阻断、verdict=ok', clean.blockers.length === 0 && clean.verdict === 'ok', JSON.stringify(clean));
    check('干净 + 已批准 → 提醒等人合并', clean.nextAction.includes('合'), clean.nextAction);

    // 多因叠加：这是本次改造的**全部意义** —— 旧的 blockageOf 只会说一条
    const multi = diagnose(mk({ mergeState: 'DIRTY', reviewDecision: 'NONE' }), {
        runSummary: { total: 3, failed: 1, pending: 0, actionRequired: 0, failedNames: ['CI'], blockedNames: [] }
    });
    check('冲突+CI红+没人评审 → 三条同时出现', multi.blockers.length === 3, JSON.stringify(kinds(multi)));
    check('三条的 kind 各不相同', new Set(kinds(multi)).size === 3, JSON.stringify(kinds(multi)));
    check('能自己动的排在最前', multi.blockers[0].owner === 'me', multi.blockers.map((b) => b.owner).join(','));
    // 冲突 + CI 红 = 2 项自己能修；「没人评审」只能等，不计入 fixCount。
    check('fixCount 只数自己能修的', multi.fixCount === 2, String(multi.fixCount));

    // 排他：冲突已经是最硬的原因，不该再叠一条 protected
    check('有具体原因时不再叠 protected', !kinds(dirty).includes('protected'), JSON.stringify(kinds(dirty)));
}

console.log(`\n${failures === 0 ? ok('全部通过') : bad(`${failures} 项失败`)}`);
process.exit(failures === 0 ? 0 : 1);
