const { test } = require('node:test');
const assert = require('node:assert');
const AlertAnalyzer = require('../src/analyses/alert');

// Records how many alerts reach the AI and the memory
const setup = () => {
    const calls = { llm: 0, memory: 0 };
    const llm = {
        isConnected: () => true,
        processAlert: async () => { calls.llm++; return { speech: 'Low battery', text: 'Battery at 11.2 V' }; }
    };
    const memory = {
        getContext: () => ({}),
        wasRecentlySent: () => false,
        addAlert: (a) => { calls.memory++; return { id: calls.memory, ...a }; }
    };
    const analyzer = new AlertAnalyzer({ debug: () => {}, error: () => {} }, {}, llm, memory, { t: (key) => key });
    return { analyzer, calls };
};

// The flat shape built by SignalKDataProvider.getNotifications()
const flat = (state, message = 'Port Water in Fuel is Normal') => ({
    path: 'notifications.propulsion.port.waterInFuel',
    state,
    severity: state,
    message,
    timestamp: '2026-10-05T10:00:00Z',
    method: []
});

test('a flat notification keeps its real state and message', () => {
    const { analyzer } = setup();
    const alert = analyzer.parseNotification(flat('alarm', 'Battery voltage low'));
    assert.strictEqual(alert.severity, 'alarm');
    assert.strictEqual(alert.message, 'Battery voltage low');
});

test('the nested delta shape is still read', () => {
    const { analyzer } = setup();
    const alert = analyzer.parseNotification({ path: 'notifications.depth', value: { state: 'warn', message: 'Shallow' } });
    assert.strictEqual(alert.severity, 'warn');
    assert.strictEqual(alert.message, 'Shallow');
});

test('normal and nominal notifications cost no AI call and no memory entry', async () => {
    const { analyzer, calls } = setup();
    assert.strictEqual(await analyzer.processAlert(flat('normal'), {}), null);
    assert.strictEqual(await analyzer.processAlert(flat('nominal'), {}), null);
    assert.deepStrictEqual(calls, { llm: 0, memory: 0 });
});

test('a real alarm is analysed and spoken', async () => {
    const { analyzer, calls } = setup();
    const result = await analyzer.processAlert(flat('alarm', 'Battery voltage low'), {});
    assert.ok(result);
    assert.strictEqual(result.severity, 'alarm');
    assert.strictEqual(result.shouldSpeak, true);
    assert.strictEqual(calls.memory, 1);
});

test('an alarm is said as it is, without waiting for the AI', async () => {
    const { analyzer, calls } = setup();
    const result = await analyzer.processAlert(flat('alarm', 'Bilge water high'), {});
    assert.strictEqual(calls.llm, 0);
    assert.ok(typeof result.speech === 'string' && !/undefined|\{value\}/.test(result.speech));
});

test('an alert comes back when it gets worse, not when it only lasts', async () => {
    const { analyzer } = setup();
    assert.ok(await analyzer.processAlert(flat('warn'), {}));
    assert.strictEqual(await analyzer.processAlert(flat('warn'), {}), null);
    assert.ok(await analyzer.processAlert(flat('emergency'), {}));
    assert.strictEqual(await analyzer.processAlert(flat('emergency'), {}), null);
    analyzer._lastSent.get('notifications.propulsion.port.waterInFuel').at -= 3 * 60_000;
    assert.ok(await analyzer.processAlert(flat('emergency'), {}), 'an emergency is repeated');
});

test('an alarm acknowledged or silenced on a display is not said again', async () => {
    const { analyzer, calls } = setup();
    const mob = (status) => ({ ...flat('emergency', 'Person Overboard!'), path: 'notifications.mob.1', status });
    assert.strictEqual(await analyzer.processAlert(mob({ acknowledged: true, silenced: false }), {}), null);
    assert.strictEqual(await analyzer.processAlert(mob({ acknowledged: false, silenced: true }), {}), null);
    assert.strictEqual(calls.memory, 0);

    const result = await analyzer.processAlert(mob({ acknowledged: false, silenced: false }), {});
    assert.strictEqual(result.shouldSpeak, true);
});

test('the answer given on a display reaches the alert check', () => {
    const SignalKDataProvider = require('../src/dataprovider/signalk');
    const path = 'notifications.mob.1';
    const status = { acknowledged: true };
    const provider = Object.create(SignalKDataProvider.prototype);
    Object.assign(provider, {
        pluginId: 'ocearo-core', lastNotificationKeys: new Set([path]),
        _getSelfPath: () => ({ state: 'emergency', message: 'Person Overboard!', status })
    });
    assert.deepStrictEqual(provider.getNotifications()[0].status, status);
});

test('an alarm that ended and came back is a new one, but a flickering one does not talk without end', async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const { analyzer } = setup();
    analyzer.getMode = () => 'moored';
    const check = async (state, seconds) => {
        now += seconds * 1000;
        const present = state ? [flat(state)] : [];
        analyzer.noteEnded(present);
        return present.length > 0 && !!await analyzer.processAlert(present[0], {});
    };
    assert.strictEqual(await check('alarm', 0), true);
    assert.strictEqual(await check('alarm', 90), false, 'the same one still on');
    assert.strictEqual(await check('normal', 30), false);
    assert.strictEqual(await check('alarm', 30), true);
    // Off and on again every 5 seconds for 10 minutes, now without any notification left
    let said = 0;
    for (let i = 0; i < 60; i++) {
        await check(null, 5);
        if (await check('alarm', 5)) said++;
    }
    assert.ok(said >= 8 && said <= 10, `${said} times`);
});

test('after a restart, an alert already given does not hide a worse one', async () => {
    const MemoryManager = require('../src/memory');
    const { analyzer } = setup();
    const { key, type } = analyzer.parseNotification(flat('warn'));
    const memory = Object.create(MemoryManager.prototype);
    memory.alertHistory = [{ key, type, severity: 'warn', timestamp: new Date().toISOString() }];
    analyzer.memory.wasRecentlySent = (...args) => memory.wasRecentlySent(...args);
    assert.strictEqual(await analyzer.processAlert(flat('warn'), {}), null);
    assert.ok(await analyzer.processAlert(flat('alarm'), {}));
});
