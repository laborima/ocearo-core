const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const createPlugin = require('../index.js');
const { PROFILE, BOAT } = require('./fixtures/profile');

const fakeServer = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocearo-plugin-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const state = { errors: [], status: null, pluginError: null, paths: {}, dir };
    state.app = {
        debug() {}, error: (m) => state.errors.push(String(m)),
        getDataDirPath: () => dir,
        getSelfPath: (p) => state.paths[p],
        getPath: () => ({}),
        handleMessage() {},
        setPluginStatus: (s) => { state.status = s; },
        setPluginError: (s) => { state.pluginError = s; },
        subscriptionmanager: { subscribe() {} },
        registerResourceProvider() {},
        selfId: 'me',
        config: { settings: { port: 1 } }
    };
    return state;
};
const OPTIONS = {
    language: 'en', llm: { enabled: false }, voice: { backend: 'console', enabled: false },
    controller: { enabled: false }, bathymetry: { enabled: false }
};

/** Routes registered with the access level each one declares */
const routesOf = (plugin) => {
    const levels = {};
    const handlers = {};
    const add = (method, level) => (p, ...fns) => {
        levels[`${method} ${p}`] = level;
        handlers[`${method} ${p}`] = fns.at(-1);
    };
    const verbs = (level) => Object.fromEntries(['get', 'post', 'put', 'delete'].map(m => [m, add(m, level)]));
    plugin.registerWithRouter({ use() {}, ...verbs('admin'), access: verbs });
    return { levels, handlers };
};
const request = async (handler, req) => {
    const out = { status: 200 };
    await handler({ body: {}, query: {}, ...req }, {
        status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; }, set() {}, end() {}
    });
    return out;
};

test('every route declares its access: crew reads and writes, nothing left to admins only', (t) => {
    const { levels } = routesOf(createPlugin(fakeServer(t).app));
    assert.ok(Object.keys(levels).length > 30);
    for (const [route, level] of Object.entries(levels)) {
        assert.strictEqual(level, route.startsWith('get ') ? 'readonly' : 'readwrite', route);
    }
});

test('the plugin starts, answers and stops, and can be stopped while it starts', async (t) => {
    const server = fakeServer(t);
    const plugin = createPlugin(server.app);
    const { handlers } = routesOf(plugin);

    await plugin.start(OPTIONS);
    assert.strictEqual(server.pluginError, null, server.errors.join('\n'));
    assert.strictEqual(server.status, 'Running');
    assert.strictEqual((await request(handlers['get /health'])).body.status, 'ok');
    // The voice is off here: the displays sound the alarms themselves
    assert.deepStrictEqual((await request(handlers['get /health'])).body.speaks, { alarms: false, collisions: false });
    assert.strictEqual((await request(handlers['get /status'])).body.anchor.dragging, false);
    assert.strictEqual((await request(handlers['get /navigation/anchor/status'])).body.state, 'raised');
    assert.strictEqual((await request(handlers['post /memory/context'], { body: { destination: { waypoint: {} } } })).status, 400);
    await plugin.stop();
    assert.strictEqual((await request(handlers['get /health'])).status, 503);

    plugin.start(OPTIONS);
    await plugin.stop();
    assert.strictEqual(server.status, 'Stopped');
    assert.strictEqual((await request(handlers['get /health'])).status, 503);
    assert.deepStrictEqual(server.errors, []);
});

test('the boat is given by the crew, kept, and read by every display', async (t) => {
    const server = fakeServer(t);
    const plugin = createPlugin(server.app);
    const { handlers } = routesOf(plugin);
    t.after(() => plugin.stop());
    // An option saved by an earlier version names a boat: it is not taken for this one
    await plugin.start({ ...OPTIONS, boat: 'dufour310gl' });
    assert.deepStrictEqual((await request(handlers['get /boat'])).body, { boat: null });
    const refused = await request(handlers['put /boat'], { body: { model: 'Trial 31' } });
    assert.deepStrictEqual([refused.status, refused.body.fields], [400, ['draft']]);
    assert.strictEqual((await request(handlers['put /boat'], { body: PROFILE })).status, 200);
    await plugin.stop();
    await plugin.start(OPTIONS);
    assert.deepStrictEqual((await request(handlers['get /boat'])).body, { boat: BOAT });
});

test('the server log keeps the cause of an error', (t) => {
    const server = fakeServer(t);
    createPlugin(server.app);
    server.app.error('Failed:', new Error('disk full').message);
    assert.deepStrictEqual(server.errors, ['Failed: disk full']);
});

test('a logbook or memory folder that cannot be used does not take the alarms away', async (t) => {
    const server = fakeServer(t);
    // Files where the folders should be
    fs.writeFileSync(path.join(server.dir, 'ocearo-logbook'), '');
    fs.writeFileSync(path.join(server.dir, 'memory'), '');
    const plugin = createPlugin(server.app);
    const { handlers } = routesOf(plugin);
    t.after(() => plugin.stop());
    await plugin.start(OPTIONS);
    assert.strictEqual(server.pluginError, null);
    assert.match(server.status, /^Running without: logbook/);
    const { status, body } = await request(handlers['get /health']);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.components.brain, true);
    assert.strictEqual((await request(handlers['get /navigation/anchor/status'])).body.state, 'raised');
});
