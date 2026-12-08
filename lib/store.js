/**
 * 本地状态：关注列表 + 查询缓存。
 *
 * 存储位置：`~/.dsh-pr-desk/state.json`
 *   - 为什么不用 DSH 自己的 storage：插件不 import 任何 `@deepseek-ai/*` 宿主包
 *     （link 安装时 Node 从物理路径往上找 node_modules 会 ERR_MODULE_NOT_FOUND），
 *     而那套 storage API 又只通过宿主包暴露；
 *   - 为什么不用 ctx.fs：它在会话工作区之外默认拒写，而关注列表是**跨会话**的。
 *
 * 缓存存在的理由：一次 `pr_desk_status` 要对每个 PR 打 2～3 个 API。GitHub 的
 * 搜索+核心接口对未认证/低配额 token 并不宽裕，反复刷新只会把自己限流。
 */
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 状态目录（可用 DSH_PR_DESK_HOME 覆盖，便于测试）。 */
export const STATE_DIR = process.env.DSH_PR_DESK_HOME || path.join(os.homedir(), '.dsh-pr-desk');
const STATE_FILE = path.join(STATE_DIR, 'state.json');

const EMPTY = { version: 1, watch: [], cache: {} };

/** 读整份状态；文件不存在或坏掉都回退到空状态（不因状态坏了让插件挂掉）。 */
export async function readState() {
    try {
        const raw = await fsp.readFile(STATE_FILE, 'utf8');
        const data = JSON.parse(raw);
        return {
            version: 1,
            watch: Array.isArray(data.watch) ? data.watch : [],
            cache: data.cache && typeof data.cache === 'object' ? data.cache : {}
        };
    } catch {
        return { ...EMPTY, watch: [], cache: {} };
    }
}

/** 写回状态。先写临时文件再 rename，避免半截文件。 */
export async function writeState(state) {
    await fsp.mkdir(STATE_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await fsp.rename(tmp, STATE_FILE);
}

/* ─────────────────────────── 关注列表 ─────────────────────────── */

/** 规范化一条关注项。支持 `owner/repo` 或 `owner/repo#123`。 */
export function normalizeWatchItem(text) {
    const s = String(text ?? '').trim();
    if (!s) return null;
    const m = /^([\w.-]+\/[\w.-]+)(?:#(\d+))?$/.exec(s);
    if (!m) return null;
    return { repo: m[1], number: m[2] ? Number(m[2]) : null };
}

/** 加关注。重复的不重复加。 */
export async function addWatch(items) {
    const state = await readState();
    const added = [];
    for (const raw of items) {
        const item = normalizeWatchItem(raw);
        if (!item) continue;
        const exists = state.watch.some((w) => w.repo === item.repo && w.number === item.number);
        if (exists) continue;
        state.watch.push(item);
        added.push(item);
    }
    if (added.length) await writeState(state);
    return { added, total: state.watch.length };
}

/** 去关注。 */
export async function removeWatch(items) {
    const state = await readState();
    const targets = items.map(normalizeWatchItem).filter(Boolean);
    const before = state.watch.length;
    state.watch = state.watch.filter((w) => !targets.some((t) => t.repo === w.repo && t.number === w.number));
    const removed = before - state.watch.length;
    if (removed) await writeState(state);
    return { removed, total: state.watch.length };
}

/** 读关注列表。 */
export async function listWatch() {
    const state = await readState();
    return state.watch;
}

/* ─────────────────────────── 缓存 ─────────────────────────── */

/**
 * 带 TTL 的缓存读取。
 *
 * @param {string} key
 * @param {number} ttlMs  过了这个时间就算没命中
 * @returns {Promise<any|null>}
 */
export async function cacheGet(key, ttlMs) {
    const state = await readState();
    const hit = state.cache[key];
    if (!hit) return null;
    const age = Date.now() - Number(hit.at ?? 0);
    if (!Number.isFinite(age) || age > ttlMs) return null;
    return hit.value ?? null;
}

/** 写缓存。顺手清掉超过 24 小时的旧条目，避免文件无限长大。 */
export async function cacheSet(key, value) {
    const state = await readState();
    const now = Date.now();
    state.cache[key] = { at: now, value };
    for (const [k, v] of Object.entries(state.cache)) {
        if (!v || now - Number(v.at ?? 0) > 24 * 3600_000) delete state.cache[k];
    }
    await writeState(state);
}

/** 清空缓存（关注列表保留）。 */
export async function clearCache() {
    const state = await readState();
    state.cache = {};
    await writeState(state);
    return { ok: true };
}
