/**
 * opencode-go-quota-pool 的本地回归：不连网、不起宿主，只验证轮转判据与用量解析。
 * 跑法：node verify.mjs
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, _internal } from './lib/index.js';

/** 相对当前时刻的 ISO 串：固定日期会过期，回归必须跟着时钟走。 */
const isoFromNow = (hours) => new Date(Date.now() + hours * 3600_000).toISOString();

function makeHome() {
    const home = mkdtempSync(join(tmpdir(), 'opencode-go-quota-pool-verify-'));
    process.env.DSH_HOME = home;
    // 回归不连网：清掉可能指向真实控制台凭据的环境变量。
    delete process.env.OPENCODE_GO_WORKSPACE_ID;
    delete process.env.OPENCODE_GO_AUTH_COOKIE;
    delete process.env.OPENCODE_GO_SESSION_COOKIE;
    return home;
}

function credentialsStore(initial) {
    const store = { ...initial };
    return {
        store,
        resolve: async (ref) => (store[ref] ? { value: store[ref], source: 'mock' } : undefined),
        set: async (ref, value) => { store[ref] = value; }
    };
}

function makeCtx(credentials, webServer) {
    const hooks = {};
    return {
        hooks,
        logger: { info: () => {}, warn: () => {} },
        on: (name, fn) => { hooks[name] = fn; },
        inject: (services, callback) => {
            if (services.includes('credentials')) callback({ get: () => credentials });
            if (services.includes('webServer')) callback({ get: () => webServer });
        }
    };
}

/** 最小 webServer：只记路由，register 返回卸载函数。 */
function makeWebServer() {
    const routes = [];
    return {
        routes,
        register: (route) => {
            routes.push(route);
            return () => {};
        }
    };
}

/** 按 registered 路由发一个假请求：req 是事件源，res 收状态码与响应体。 */
function callRoute(webServer, method, url, body) {
    const route = webServer.routes.find((entry) => url.startsWith(entry.path));
    assert.ok(route, `路由 ${url} 应已注册`);
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    const res = {
        status: 0,
        payload: '',
        writeHead(status) { this.status = status; },
        end(chunk) { this.payload = chunk ? String(chunk) : ''; }
    };
    const done = route.handler(req, res);
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
    return done.then(() => ({ status: res.status, json: res.payload ? JSON.parse(res.payload) : null }));
}

const text = (value) => ({ type: 'text', text: value });
const finishError = (message, code) => ({ type: 'finish', reason: { kind: 'error', failure: { message, code: code ?? 'PI_AI_ERROR' } } });

/** apply + 等首次迁移落盘：不留异步尾巴，否则上一个用例的 saveState 会写进下一个用例的 DSH_HOME。 */
async function boot(ctx, config) {
    apply(ctx, config);
    await new Promise((resolve) => setImmediate(resolve));
}

async function collect(iterator) {
    const chunks = [];
    for await (const chunk of iterator) chunks.push(chunk);
    return chunks;
}

async function runStream(ctx, provider, next) {
    const handler = ctx.hooks['llm/stream'];
    assert.equal(typeof handler, 'function', 'llm/stream 应该被挂钩');
    return collect(handler({ provider }, next));
}

function readState() {
    return JSON.parse(readFileSync(join(process.env.DSH_HOME, 'opencode-go-pool.json'), 'utf8'));
}

const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

test('首次启动把生效 key 迁进槽 a（幂等）', async () => {
    makeHome();
    const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-active' });
    const ctx = makeCtx(credentials);
    await boot(ctx, {});
    assert.equal(credentials.store.OPENCODE_GO_POOL_A, 'key-active');
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-active');
    assert.equal(readState().active, 'a');
});

test('只有 reached limit 才轮转', async () => {
    makeHome();
    const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-a', OPENCODE_GO_POOL_A: 'key-a', OPENCODE_GO_POOL_B: 'key-b' });
    const ctx = makeCtx(credentials);
    await boot(ctx, {});
    const chunks = await runStream(ctx, 'opencode-go', () => (async function* () {
        yield text('partial');
        yield finishError('You have reached your usage limit for this period.', 'QUOTA');
    })());
    assert.equal(chunks.at(-1).reason.kind, 'error');
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-b', 'reached limit 应切到槽 b');
    const state = readState();
    assert.equal(state.active, 'b');
    assert.ok(state.slots.a.cooldownUntil, '失败槽应进冷却');
});

test('限流 / 认证 / 网络错误都不轮转', async () => {
    for (const message of ['Rate limit exceeded (429)', 'Unauthorized: invalid api key', 'fetch failed']) {
        makeHome();
        const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-a', OPENCODE_GO_POOL_A: 'key-a', OPENCODE_GO_POOL_B: 'key-b' });
        const ctx = makeCtx(credentials);
        await boot(ctx, {});
        await runStream(ctx, 'opencode-go', () => (async function* () {
            yield finishError(message);
        })());
        assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-a', `「${message}」不应触发轮转`);
    }
});

test('冷却期内不切回', async () => {
    makeHome();
    const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-a', OPENCODE_GO_POOL_A: 'key-a', OPENCODE_GO_POOL_B: 'key-b' });
    const ctx = makeCtx(credentials);
    await boot(ctx, {});
    await runStream(ctx, 'opencode-go', () => (async function* () {
        yield finishError('reached limit');
    })());
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-b');
    await runStream(ctx, 'opencode-go', () => (async function* () {
        yield finishError('reached limit');
    })());
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-b', '冷却期内不应切回 a');
    assert.equal(readState().active, 'b');
});

test('非 opencode-go 的失败直通，不切 key', async () => {
    makeHome();
    const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-a', OPENCODE_GO_POOL_A: 'key-a', OPENCODE_GO_POOL_B: 'key-b' });
    const ctx = makeCtx(credentials);
    await boot(ctx, {});
    const chunks = await collect(ctx.hooks['llm/stream']({ provider: 'deepseek' }, () => (async function* () {
        yield finishError('reached limit');
    })()));
    assert.equal(chunks.length, 1);
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-a');
});

test('next() 只调用一次（0.2.2 的守卫）', async () => {
    makeHome();
    const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-a', OPENCODE_GO_POOL_A: 'key-a', OPENCODE_GO_POOL_B: 'key-b' });
    const ctx = makeCtx(credentials);
    await boot(ctx, {});
    let calls = 0;
    await runStream(ctx, 'opencode-go', () => {
        calls += 1;
        return (async function* () { yield finishError('reached limit'); })();
    });
    assert.equal(calls, 1, '不应二次调用 next()');
});

test('用量解析：meters 归一成剩余百分比与重置倒计时', () => {
    const windows = _internal.parseMeters({
        access: {
            endsAt: isoFromNow(5),
            meters: {
                fiveHour: { usedMicroCents: '3000000', limitMicroCents: '12000000', resetsAt: isoFromNow(1) },
                week: { usedMicroCents: '5000000', limitMicroCents: '30000000', resetsAt: isoFromNow(48) },
                month: { usedMicroCents: '10000000', limitMicroCents: '60000000', resetsAt: isoFromNow(240) }
            }
        }
    }).windows;
    assert.deepEqual(windows.map((window) => window.key), ['rolling', 'weekly', 'monthly']);
    assert.equal(windows[0].remainingPercent, 75);
    assert.ok(windows[0].resetInSeconds > 0);
    assert.notEqual(windows[0].resetText, '0m');
});

test('用量解析：没有 meters 时给出原因', () => {
    const parsed = _internal.parseMeters({ access: {} });
    assert.equal(parsed.windows.length, 0);
    assert.equal(parsed.reason, 'no-meters');
});

test('用量解析（zen）：毫秒时间戳与 ISO 串都算重置倒计时', () => {
    const ms = Date.now() + 3600 * 1000;
    const windows = _internal.parseZenUsage({
        usage: {
            rolling: { percent: 25, resetsAt: ms },
            weekly: { percent: 60, resetsAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString() },
            monthly: { percent: 80, resetsAt: ms }
        }
    }).windows;
    assert.deepEqual(windows.map((window) => window.key), ['rolling', 'weekly', 'monthly']);
    assert.equal(windows[0].remainingPercent, 75);
    assert.equal(windows[1].remainingPercent, 40);
    assert.ok(windows[0].resetInSeconds > 0 && windows[1].resetInSeconds > 0);
});

test('用量解析（zen）：没有 usage 时给出原因', () => {
    const parsed = _internal.parseZenUsage({});
    assert.equal(parsed.windows.length, 0);
    assert.equal(parsed.reason, 'no-usage');
});

test('分模型用量：按 token 合计排序并给出占比，零用量的模型不进列表', () => {
    const parsed = _internal.parseModelUsage({
        items: [
            { provider: 'opencode-go', model: 'big', totalInputTokens: 300, totalOutputTokens: 100 },
            { provider: 'opencode-go', model: 'small', totalInputTokens: 100, totalOutputTokens: 0 },
            { provider: 'opencode-go', model: 'zero', totalInputTokens: 0, totalOutputTokens: 0 }
        ]
    });
    assert.equal(parsed.models.length, 2);
    assert.equal(parsed.models[0].model, 'big');
    assert.equal(parsed.models[0].sharePercent, 80);
    assert.equal(parsed.totalTokens, '500');
});

test('自定义 rotateOnMessage 替换默认判据', async () => {
    makeHome();
    const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-a', OPENCODE_GO_POOL_A: 'key-a', OPENCODE_GO_POOL_B: 'key-b' });
    const ctx = makeCtx(credentials);
    await boot(ctx, { rotateOnMessage: 'quota exhausted' });
    await runStream(ctx, 'opencode-go', () => (async function* () {
        yield finishError('reached limit');
    })());
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-a', '默认判据已被替换，不应轮转');
    await runStream(ctx, 'opencode-go', () => (async function* () {
        yield finishError('quota exhausted');
    })());
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-b');
});

test('冷却到期后可以切回原槽', async () => {
    makeHome();
    const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-a', OPENCODE_GO_POOL_A: 'key-a', OPENCODE_GO_POOL_B: 'key-b' });
    let ctx = makeCtx(credentials);
    await boot(ctx, {});
    await runStream(ctx, 'opencode-go', () => (async function* () {
        yield finishError('reached limit');
    })());
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-b');
    const state = readState();
    state.slots.a.cooldownUntil = new Date(Date.now() - 1000).toISOString();
    writeFileSync(join(process.env.DSH_HOME, 'opencode-go-pool.json'), JSON.stringify(state));
    ctx = makeCtx(credentials);
    await boot(ctx, {});
    await runStream(ctx, 'opencode-go', () => (async function* () {
        yield finishError('reached limit');
    })());
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-a', '冷却到期后应能切回 a');
});

test('管理路由：status 不回显 key，switch 与 set 生效，坏参数 400', async () => {
    makeHome();
    const credentials = credentialsStore({ OPENCODE_GO_API_KEY: 'key-a', OPENCODE_GO_POOL_A: 'key-a', OPENCODE_GO_POOL_B: 'key-b' });
    const webServer = makeWebServer();
    await boot(makeCtx(credentials, webServer), {});

    const status = await callRoute(webServer, 'GET', '/plugins/opencode-go-pool/status');
    assert.equal(status.status, 200);
    assert.equal(status.json.active, 'a');
    assert.equal(status.json.slots.a.configured, true);
    assert.equal(JSON.stringify(status.json).includes('key-a'), false, 'status 不应回显 key');

    const switched = await callRoute(webServer, 'POST', '/plugins/opencode-go-pool/switch', { slot: 'b' });
    assert.equal(switched.json.changed, true);
    assert.equal(credentials.store.OPENCODE_GO_API_KEY, 'key-b');

    const set = await callRoute(webServer, 'POST', '/plugins/opencode-go-pool/set', { slot: 'a', key: 'key-a2' });
    assert.equal(set.json.ok, true);
    assert.equal(credentials.store.OPENCODE_GO_POOL_A, 'key-a2');

    const badSlot = await callRoute(webServer, 'POST', '/plugins/opencode-go-pool/set', { slot: 'z', key: 'x' });
    assert.equal(badSlot.status, 400);
    const emptyKey = await callRoute(webServer, 'POST', '/plugins/opencode-go-pool/set', { slot: 'a', key: '  ' });
    assert.equal(emptyKey.status, 400);

    const missing = await callRoute(webServer, 'GET', '/plugins/opencode-go-pool/nope');
    assert.equal(missing.status, 404);
});

let failed = 0;
for (const { name, fn } of cases) {
    try {
        await fn();
        console.log(`ok   ${name}`);
    } catch (error) {
        failed += 1;
        console.log(`FAIL ${name}: ${error.message}`);
    }
}

if (failed > 0) {
    console.error(`${failed} 个用例失败`);
    process.exit(1);
}
console.log(`${cases.length} 个用例通过`);
