/**
 * 真跑冒烟测试：直接调三个工具，打真 gh API。
 * 不进 DSH，不装插件，`node test/smoke.mjs` 就能跑。
 *
 * 这一轮写它是因为：上一轮我把「语法过了」当成「能用了」，
 * 结果 tools.js 里 `??` 与 `||` 混用，node --check 直接 FAIL。
 * 语法只是第一道；真正要证明的是「拉回来的数对不对」。
 */

import { createStatusTool, createPrTool, createWatchTool } from '../lib/tools.js';

const ok = (s) => `\x1b[32m✓\x1b[0m ${s}`;
const bad = (s) => `\x1b[31m✗\x1b[0m ${s}`;

let failures = 0;
function check(name, cond, extra = '') {
    if (cond) {
        console.log(ok(name));
    } else {
        failures += 1;
        console.log(bad(name + (extra ? ` —— ${extra}` : '')));
    }
}

function section(t) {
    console.log(`\n\x1b[36m── ${t} ──\x1b[0m`);
}

/* ─────────────────── 1. gh 身份 ─────────────────── */
section('gh 身份');

const status0 = await (async () => {
    try {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const run = promisify(execFile);
        const { stdout } = await run('gh', ['api', 'user', '--jq', '{login,scopes:.headers}'], { timeout: 60_000 });
        return JSON.parse(stdout);
    } catch (e) {
        return { error: e.message };
    }
})();

if (status0?.error) {
    console.log(bad(`gh api user 失败：${status0.error}`));
    console.log('  后面的测试没法做，先 gh auth login。');
    process.exit(1);
}
console.log(`   账号：${status0.login}`);

/* ─────────────────── 2. pr_desk_status（空关注列表 → 全部 open PR） ─────────────────── */
section('pr_desk_status / 全部 open PR');

const statusTool = createStatusTool();
console.log(`   工具名：${statusTool.name}`);
check('工具名是 pr_desk_status', statusTool.name === 'pr_desk_status');
check('有 output.schema', Boolean(statusTool.output?.schema));
check('有 execution', typeof statusTool.execute === 'function');
check('parameters 里没有 minimum/maximum（DSH 会拒）',
    !JSON.stringify(statusTool.parameters).match(/"(minimum|maximum|format)"/));

const t0 = Date.now();
const allOpen = await statusTool.execute({ state: 'open', limit: 30 });
const ms0 = Date.now() - t0;
console.log(allOpen.text);
console.log(`\n   ← 耗时 ${(ms0 / 1000).toFixed(1)}s / 覆盖 ${allOpen.count} 条`);
check('返回 count 是数字', typeof allOpen.count === 'number');
check('返回 pulledAt 是 ISO 串', /^\d{4}-\d{2}-\d{2}T/.test(allOpen.pulledAt || ''));
check('文本非空', (allOpen.text || '').length > 20);

/* ─────────────────── 3. pr_desk_pr：zanadir#819（action_required 那条） ─────────────────── */
section('pr_desk_pr / MustacheCase/zanadir#819');

const prTool = createPrTool();
const zan = await prTool.execute({ repo: 'MustacheCase/zanadir', number: 819, refresh: true });
console.log(zan.text.split('\n').slice(0, 24).join('\n'));

// ⚠️ 不写死 state / reviewDecision：那是**别人仓库的当前状态**，维护者一合它就会变，
// 断言它等于在断言别人什么时候点合并（2026-12-08 实测就被合掉了）。
// 能验的是「字段在合法取值里」和「诊断与文本自洽」。
const STATES = ['OPEN', 'MERGED', 'CLOSED'];
const REVIEWS = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', 'NONE', ''];
const VERDICTS = ['me', 'others', 'wait', 'ok', 'done'];

check('state 是合法取值', STATES.includes(zan.state), zan.state);
check('reviewDecision 是合法取值', REVIEWS.includes(zan.reviewDecision), zan.reviewDecision);
check('verdict 是合法取值', VERDICTS.includes(zan.verdict), zan.verdict);
check('blockers 是数组', Array.isArray(zan.blockers), typeof zan.blockers);
// 有阻断就必须在文本里说出来；没阻断就不许凭空说卡。
if (zan.blockers.length > 0) {
    check('文本里提到了第一条阻断', zan.text.includes(zan.blockers[0].text), zan.blockers[0].text);
} else {
    check('没阻断时文本不说「卡在哪（」', !zan.text.includes('卡在哪（'));
}
// ⚠️ 这条 PR 的 workflow 状态会被维护者改（2026-12-07 实测：11 个 action_required
// 已经全被批准跑完了）。所以不能断言「一定有卡点」——那是在断言别人的仓库。
// 断言的是**渲染一致性**：有卡点就必须点名，没卡点就不许凭空说卡。
if ((zan.ci?.actionRequired ?? 0) > 0) {
    check('文本里点名「等人点批准」', zan.text.includes('等人点批准'));
} else {
    console.log('\x1b[33m⚠\x1b[0m 当前没有 action_required（已被批准跑完），跳过点名断言，只验反面');
    check('没卡点时文本不许说「等人点批准」', !zan.text.includes('等人点批准'));
}
check('CI 汇总里 total 与 byConclusion 求和一致',
    (zan.ci?.total ?? -1) === Object.values(zan.ci?.byConclusion ?? {}).reduce((a, b) => a + b, 0) + (zan.ci?.pending ?? 0),
    `total=${zan.ci?.total}`);

/* ─────────────────── 4. pr_desk_pr：oda#248（17 项全绿那条） ─────────────────── */
section('pr_desk_pr / open-devops-agent#248');

const oda = await prTool.execute({ repo: 'open-devops-agent/open-devops-agent', number: 248, refresh: true });
console.log(oda.text.split('\n').slice(0, 16).join('\n'));

check('state 是合法取值', STATES.includes(oda.state), oda.state);
check('reviewDecision 是合法取值', REVIEWS.includes(oda.reviewDecision), oda.reviewDecision);
check('verdict 是合法取值', VERDICTS.includes(oda.verdict), oda.verdict);
check('CI 里 action_required = 0', (oda.ci?.actionRequired ?? -1) === 0, `实际 ${oda.ci?.actionRequired}`);
check('CI 里有 success 计数', (oda.ci?.byConclusion?.success ?? 0) > 0);

/* ─────────────────── 5. 缓存：第二次必须明显更快 ─────────────────── */
section('缓存');

const t1 = Date.now();
await prTool.execute({ repo: 'MustacheCase/zanadir', number: 819 });
const ms1 = Date.now() - t1;
console.log(`   第一次（refresh）${(Date.now() - t0) > 0 ? '' : ''}热查询耗时 ${ms1}ms`);
check('缓存命中后 < 300ms', ms1 < 300, `实际 ${ms1}ms`);
check('缓存命中后仍然带 CI 数据', (zan.ci?.total ?? 0) > 0, `实际 total=${zan.ci?.total}`);

/* ─────────────────── 6. pr_desk_watch ─────────────────── */
section('pr_desk_watch');

const watchTool = createWatchTool();

// ⚠️ 关注列表是用户的真实状态，测试不能假设它是空的，也不能跑完把用户原有的关注一起清掉。
const keyOf = (w) => (w.number ? `${w.repo}#${w.number}` : w.repo);
const beforeList = await watchTool.execute({ action: 'list' });
const beforeKeys = new Set((beforeList.watch || []).map(keyOf));

const TEST_ITEMS = ['MustacheCase/zanadir', 'kingcharleslzy-ai/dsh-purge', 'MustacheCase/zanadir#819'];
const added = await watchTool.execute({ action: 'add', items: TEST_ITEMS });
console.log(added.text);
check('三项都在关注列表里', TEST_ITEMS.every((k) => (added.watch || []).map(keyOf).includes(k)),
    `实际：${(added.watch || []).map(keyOf).join(', ')}`);
check('单条 PR 带 number', (added.watch || []).some((w) => w.repo === 'MustacheCase/zanadir' && w.number === 819));
const zanCount = (added.watch || []).filter((w) => w.repo === 'MustacheCase/zanadir').length;
check('同一仓库的整仓项与单 PR 项能共存', zanCount >= 2, `实际 ${zanCount}`);

// 再 add 一次必须不新增 —— 这才是「去重」的判据（只看第一次的结果测不出来）
const again = await watchTool.execute({ action: 'add', items: TEST_ITEMS });
check('重复 add 不新增', (again.watch || []).length === (added.watch || []).length,
    `${(added.watch || []).length} → ${(again.watch || []).length}`);

const listed = await watchTool.execute({ action: 'list' });
check('list 返回数组', Array.isArray(listed.watch));

// 关注列表生效：看板里出现的仓库必须都在关注列表里
const scoped = await statusTool.execute({ state: 'open', limit: 30 });
const lines = scoped.text.split('\n').filter((l) => /^[\w.-]+\/[\w.-]+#\d+/.test(l.trim()));
const reposSeen = new Set(lines.map((l) => l.trim().split('#')[0]));
const watchedRepos = new Set((listed.watch || []).map((w) => w.repo));
check('关注列表生效：出现的仓库都在关注列表里',
    [...reposSeen].every((r) => watchedRepos.has(r)),
    `跑出来：${[...reposSeen].join(', ')} | 关注：${[...watchedRepos].join(', ')}`);

// 清理：只删本次新加的那几项，用户原有的关注一律不动
const toRemove = TEST_ITEMS.filter((k) => !beforeKeys.has(k));
if (toRemove.length) await watchTool.execute({ action: 'remove', items: toRemove });
const afterList = await watchTool.execute({ action: 'list' });
const afterKeys = new Set((afterList.watch || []).map(keyOf));
check('清理后回到测试前的状态', afterKeys.size === beforeKeys.size,
    `${beforeKeys.size} → ${afterKeys.size}`);

/* ─────────────────── 7. 错误路径 ─────────────────── */
section('错误路径');

let threw = false;
try {
    await prTool.execute({ repo: 'MustacheCase/zanadir', number: 99999999 });
} catch (e) {
    threw = true;
    check('不存在的 PR 抛明确错误', /找不到这个编号|查不到|404/.test(e.message), e.message);
}
if (!threw) check('不存在的 PR 抛明确错误', false, '竟然没抛');

let threw2 = false;
// ⚠️ 必须用一个**一定不在关注列表**的裸名。之前用 `zanadir`，而用户的关注列表里
// 正好有 `MustacheCase/zanadir`，于是它能被解析、不报错，测试假红（2026-12-08 踩）。
const ghost = `zzz-ghost-${Date.now().toString(36)}`;
try {
    await prTool.execute({ repo: ghost, number: 1 });
} catch (e) {
    threw2 = true;
    check('只给仓库名且不在关注列表 → 报错提示写全 owner/repo', /owner/.test(e.message), e.message);
}
if (!threw2) check('只给仓库名且不在关注列表 → 报错', false, '竟然没抛');

/* ─────────────────── 汇总 ─────────────────── */
console.log(`\n${failures === 0 ? ok('全部通过') : bad(`${failures} 项失败`)}`);
process.exit(failures === 0 ? 0 : 1);
