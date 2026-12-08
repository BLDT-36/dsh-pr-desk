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
    const unknown = blockageOf(openPr, blocked, null);
    check('权限未知 → 不加「你能点/只能等」', !unknown.includes('你能点') && !unknown.includes('只能等'), unknown);
    check('权限未知 → 仍然说「CI 等人批」', unknown.startsWith('CI 等人批'), unknown);

    check('多层权限各说各话', permissionLevelText({ admin: true }) === '管理员'
        && permissionLevelText({ maintain: true }) === '维护'
        && permissionLevelText({ push: true }) === '可推送'
        && permissionLevelText({ triage: true }) === '可分类'
        && permissionLevelText({}) === '只读');
}

console.log(`\n${failures === 0 ? ok('全部通过') : bad(`${failures} 项失败`)}`);
process.exit(failures === 0 ? 0 : 1);
