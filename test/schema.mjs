/**
 * Schema 合规测试：用 DSH 内核真实的校验器（test/_dsn-jsonschema.mjs，从 app.asar 抽出）
 * 验证本插件三个工具的 output.schema 合法，且**真实输出值**也通过校验。
 *
 * 为什么要有这个：DSH 的 JSON Schema 只支持一个子集
 * （type / oneOf / properties / required / additionalProperties / items / enum / const + 注解）。
 * 写了子集外的关键字，注册时直接抛 UNSUPPORTED_SCHEMA，插件整个起不来；
 * 而声明了 `type: 'string'` 却返回 null，输出校验会判类型错。
 * 这两类错误在 DSH 重启前都看不出来 —— 所以必须离线验。
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createStatusTool, createPrTool, createWatchTool } from '../lib/tools.js';

const here = dirname(fileURLToPath(import.meta.url));
const VALIDATOR = join(here, '_dsn-jsonschema.mjs');

if (!existsSync(VALIDATOR)) {
    console.log('跳过 schema 校验：没找到 test/_dsn-jsonschema.mjs。');
    console.log('先生成它：python test/_extract.py（从本机 DSH 的 app.asar 抽出内核校验器）。');
    console.log('没有它也能跑，只是注册期才会发现 schema 写错。');
    process.exit(0);
}

const { assertSupportedJsonSchema, validateJsonSchemaValue } = await import('./_dsn-jsonschema.mjs');

let failures = 0;
const ok = (s) => `\x1b[32m✓\x1b[0m ${s}`;
const bad = (s) => `\x1b[31m✗\x1b[0m ${s}`;
function check(label, pass, detail) {
    if (pass) { console.log(ok(label)); return; }
    failures += 1;
    console.log(bad(label) + (detail ? `\n    ${detail}` : ''));
}

const tools = [
    ['pr_desk_status', createStatusTool()],
    ['pr_desk_pr', createPrTool()],
    ['pr_desk_watch', createWatchTool()],
];

console.log('\n── schema 合法性（注册期会跑的那个检查） ──');
for (const [name, tool] of tools) {
    let err = '';
    try {
        assertSupportedJsonSchema(tool.parameters);
        assertSupportedJsonSchema(tool.output.schema);
    } catch (e) {
        err = e.message;
    }
    check(`${name}：parameters + output.schema 都在支持子集内`, err === '', err);
}

console.log('\n── 真实输出值的类型合规 ──');
/** 拿一个工具的真实输出，喂给校验器。 */
async function verifyValue(name, tool, args) {
    let value;
    try {
        value = await tool.execute(args);
    } catch (e) {
        check(`${name}：能跑出结果`, false, e.message);
        return null;
    }
    const violations = validateJsonSchemaValue(tool.output.schema, value, 'output');
    check(`${name}：输出值通过 schema 校验`, violations.length === 0, violations.join('; '));
    return value;
}

// 关注列表：只读，不会动用户的清单
await verifyValue('pr_desk_watch', createWatchTool(), { action: 'list' });

const statusOut = await verifyValue('pr_desk_status', createStatusTool(), { state: 'open', limit: 5 });
if (statusOut) {
    check('pr_desk_status：count 是数字', typeof statusOut.count === 'number', `实际 ${typeof statusOut.count}`);
    check('pr_desk_status：pulledAt 是 ISO 字符串',
        typeof statusOut.pulledAt === 'string' && !Number.isNaN(Date.parse(statusOut.pulledAt)),
        `实际 ${statusOut.pulledAt}`);
}

// PR 详情：挑一条真实存在的，顺带验 canApprove / blockers / ci 的 null 处理
const prTool = createPrTool();
const prOut = await verifyValue('pr_desk_pr', prTool, { repo: 'MustacheCase/zanadir', number: 819 });
if (prOut) {
    check('pr_desk_pr：verdict 在五个取值里',
        ['done', 'me', 'others', 'wait', 'ok'].includes(prOut.verdict), `实际 ${prOut.verdict}`);
    check('pr_desk_pr：blockers 是数组', Array.isArray(prOut.blockers));
    check('pr_desk_pr：blockers 每项都有 kind/text/owner/fix',
        prOut.blockers.every((b) => b.kind && b.text && b.owner && typeof b.fix === 'string'),
        JSON.stringify(prOut.blockers));
    check('pr_desk_pr：canApprove 是布尔或 null',
        prOut.canApprove === null || typeof prOut.canApprove === 'boolean',
        `实际 ${JSON.stringify(prOut.canApprove)}`);
}

console.log(`\n${failures === 0 ? ok('全部通过') : bad(`${failures} 项失败`)}`);
process.exit(failures === 0 ? 0 : 1);
