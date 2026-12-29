const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AnchorPlugin = require('../src/anchor/anchor-plugin');

const HERE = { latitude: 46.15, longitude: -1.2 };
/** A point `metres` north of HERE */
const north = (metres) => ({ latitude: HERE.latitude + metres / 111195, longitude: HERE.longitude });

const setup = (t, { paths = {}, options = {}, saved } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocearo-anchor-'));
    if (saved) fs.writeFileSync(path.join(dir, 'ocearo-anchor-state.json'), saved);
    const notified = {};
    const subscriptions = [];
    const app = {
        debug() {}, error() {},
        getDataDirPath: () => dir,
        getSelfPath: (p) => paths[p],
        handleMessage: (id, delta) => {
            for (const { path: p, value } of delta.updates[0].values) notified[p] = value;
        },
        subscriptionmanager: {
            subscribe: (sub, unsubscribes, onError, onDelta) => {
                subscriptions.push(onDelta);
                unsubscribes.push(() => {});
            }
        }
    };
    const plugin = new AnchorPlugin(app, 'ocearo-core', { anchor: options }, { t: (key) => key });
    t.after(() => {
        plugin.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const move = (value) => subscriptions.at(-1)({ updates: [{ values: [{ path: 'navigation.position', value }] }] });
    const drag = () => notified['notifications.navigation.anchor.drag'];
    return { plugin, move, drag, notified, subscriptions, paths };
};
const at = (value) => ({ value, timestamp: new Date().toISOString() });

/** Calls a REST route of the plugin */
const call = (plugin, method, route, body = {}) => {
    const routes = {};
    const register = (verb) => (p, handler) => { routes[`${verb} ${p}`] = handler; };
    AnchorPlugin.registerRoutes({ get: register('get'), post: register('post') }, () => plugin);
    const out = { status: 200 };
    const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
    routes[`${method} ${route}`]({ body, query: {} }, res);
    return out;
};

test('the drag alarm ignores one GPS glitch, then sounds, and clears once back inside', (t) => {
    const { plugin, move, drag } = setup(t, { paths: { 'navigation.position': at(HERE) } });
    assert.ok(plugin.dropHere());
    move(north(200));
    move(north(5));
    assert.ok(!drag(), 'one glitch is no drag');
    for (let i = 0; i < 3; i++) move(north(60));
    assert.strictEqual(drag().state, 'emergency');
    assert.ok(plugin.anchorAlarm.isDragging());
    for (let i = 0; i < 3; i++) move(north(5));
    assert.strictEqual(drag(), null);
});

test('an invalid position neither moves the boat nor clears the alarm', (t) => {
    const { plugin, move, drag } = setup(t, { paths: { 'navigation.position': at(HERE) } });
    plugin.dropHere();
    for (let i = 0; i < 3; i++) move(north(60));
    for (let i = 0; i < 5; i++) move({ latitude: null, longitude: null });
    assert.strictEqual(drag().state, 'emergency');
    assert.ok(Math.abs(plugin.getCurrentRadius() - 60) < 1);
});

test('the crew is told when the GPS goes silent, and when it is back', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    const { plugin, move, notified } = setup(t, { paths: { 'navigation.position': at(HERE) } });
    plugin.dropHere();
    move(HERE);
    const lost = () => notified['notifications.navigation.anchor.positionLost'];
    t.mock.timers.tick(30_000);
    assert.ok(!lost());
    t.mock.timers.tick(40_000);
    assert.strictEqual(lost().state, 'alarm');
    move(HERE);
    assert.strictEqual(lost(), null);
});

test('starting twice subscribes once', (t) => {
    const { plugin, subscriptions } = setup(t, { paths: { 'navigation.position': at(HERE) } });
    plugin.dropHere();
    plugin.handleModeChange('anchored');
    assert.strictEqual(subscriptions.length, 1);
});

test('configured radius and early warning are used', (t) => {
    const { plugin, move, notified } = setup(t, {
        paths: { 'navigation.position': at(HERE) }, options: { defaultRadius: 100, watchRadiusPercent: 50 }
    });
    plugin.dropHere();
    assert.strictEqual(plugin.anchorState.maxRadius, 100);
    move(north(60));
    assert.strictEqual(notified['notifications.navigation.anchor.watch'].state, 'warn');
});

test('a radius chosen by the crew survives a restart; damaged state does not arm a blind alarm', (t) => {
    const chosen = setup(t, { saved: JSON.stringify({ state: 'raised', maxRadius: 45, radiusChosen: true }) });
    chosen.plugin.start();
    assert.strictEqual(chosen.plugin.anchorState.maxRadius, 45);

    const damaged = setup(t, { saved: JSON.stringify({ state: 'dropped', position: {}, maxRadius: 'x' }) });
    damaged.plugin.start();
    assert.strictEqual(damaged.plugin.getState(), 'raised');
    assert.strictEqual(damaged.plugin.anchorState.maxRadius, 30);
});

test('REST: reposition without a position is refused, with one it arms the alarm ahead of the bow', (t) => {
    const { plugin, paths, subscriptions } = setup(t);
    const body = { rodeLength: 50, anchorDepth: 30 };
    assert.strictEqual(call(plugin, 'post', '/navigation/anchor/reposition', body).status, 422);
    assert.strictEqual(plugin.getState(), 'raised');

    paths['navigation.position'] = at(HERE);
    paths['navigation.headingTrue'] = { value: 0 };
    paths['navigation.courseOverGroundTrue'] = { value: Math.PI };   // swinging astern
    const done = call(plugin, 'post', '/navigation/anchor/reposition', body);
    assert.strictEqual(done.status, 200);
    assert.strictEqual(subscriptions.length, 1);
    const metres = (done.body.anchorPosition.latitude - HERE.latitude) * 111195;
    assert.ok(Math.abs(metres - 40) < 0.5, `anchor 40 m to the north, got ${metres}`);
});

test('REST: drop confirms the anchor down, raise forgets its distance', (t) => {
    const { plugin, move } = setup(t, { paths: { 'navigation.position': at(HERE) } });
    assert.strictEqual(call(plugin, 'post', '/navigation/anchor/drop').body.anchorState.state, 'dropped');
    move(north(10));
    call(plugin, 'post', '/navigation/anchor/raise');
    const status = call(plugin, 'get', '/navigation/anchor/status').body;
    assert.deepStrictEqual([status.state, status.currentRadius, status.dragging], ['raised', null, false]);
});

test('an old position does not place the anchor', (t) => {
    const { plugin } = setup(t, {
        paths: { 'navigation.position': { value: HERE, timestamp: new Date(Date.now() - 3600e3).toISOString() } }
    });
    assert.strictEqual(plugin.dropHere(), false);
});

test('REST: a compass that died does not place the anchor', (t) => {
    const { plugin, paths } = setup(t, { paths: { 'navigation.position': at(HERE) } });
    paths['navigation.headingTrue'] = { value: 0, timestamp: new Date(Date.now() - 3600e3).toISOString() };
    const done = call(plugin, 'post', '/navigation/anchor/reposition', { rodeLength: 50, anchorDepth: 30 });
    assert.deepStrictEqual(done.body.anchorPosition, HERE);
});

test('REST: reposition by hand: previewed, applied, undone, and only once', (t) => {
    const { plugin, move } = setup(t, { paths: { 'navigation.position': at(HERE) } });
    const reposition = '/navigation/anchor/reposition';
    const body = { rodeLength: 50, anchorDepth: 30, bearing: 180 };

    const preview = call(plugin, 'post', reposition, { ...body, preview: true });
    assert.deepStrictEqual([preview.status, preview.body.bearingSource, plugin.getState()], [200, 'manual', 'raised']);
    const metres = (preview.body.anchorPosition.latitude - HERE.latitude) * 111195;
    assert.ok(Math.abs(metres + 40) < 0.5, `40 m to the south, got ${metres}`);

    plugin.dropHere();
    move(north(5));
    const before = call(plugin, 'get', '/navigation/anchor/status').body;
    assert.strictEqual(before.canUndo, false);
    const done = call(plugin, 'post', reposition, body);
    assert.deepStrictEqual([done.body.canUndo, done.body.anchorPosition], [true, preview.body.anchorPosition]);
    const undone = call(plugin, 'post', `${reposition}/undo`);
    assert.deepStrictEqual([undone.status, undone.body.anchorPosition, undone.body.rodeLength],
        [200, before.position ?? HERE, before.rodeLength ?? null]);
    assert.strictEqual(call(plugin, 'post', `${reposition}/undo`).status, 409);

    for (const bearing of [-1, 361, 'north']) {
        assert.strictEqual(call(plugin, 'post', reposition, { ...body, bearing }).status, 400, String(bearing));
    }
});

test('REST: an endless radius is refused, the drag alarm would never sound', (t) => {
    const { plugin } = setup(t, { paths: { 'navigation.position': at(HERE) } });
    const before = plugin.anchorState.maxRadius;
    assert.strictEqual(call(plugin, 'post', '/navigation/anchor/radius', { value: 'Infinity' }).status, 400);
    assert.strictEqual(plugin.anchorState.maxRadius, before);
});

test('a radius too large to warn in time is refused, and brought down when it was saved', (t) => {
    const { plugin } = setup(t);
    const refused = call(plugin, 'post', '/navigation/anchor/radius', { value: 3000 });
    assert.strictEqual(refused.status, 400);
    assert.match(refused.body.message, /500/);
    assert.strictEqual(plugin.anchorState.maxRadius, 30);
    assert.strictEqual(call(plugin, 'post', '/navigation/anchor/radius', { value: 500 }).status, 200);

    const saved = setup(t, { saved: JSON.stringify({ state: 'raised', maxRadius: 3000, radiusChosen: true }) });
    saved.plugin.start();
    assert.strictEqual(saved.plugin.anchorState.maxRadius, 500);
    assert.strictEqual(setup(t, { options: { defaultRadius: 3000 } }).plugin.anchorState.maxRadius, 500);
});
