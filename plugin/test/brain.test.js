const { test } = require('node:test');
const assert = require('node:assert');
const Brain = require('../src/brain');
const ConfigManager = require('../src/config');

/** A brain under way, whose voice and logbook only record */
const setup = (t, config = {}) => {
    const said = [];
    const logged = [];
    const world = { vessel: {}, notifications: [], alerts: [], position: null };
    const app = {
        debug() {}, error() {}, getDataDirPath: () => '/nonexistent',
        setPluginError: (m) => { world.pluginError = m; }, setPluginStatus: (m) => { world.pluginError = null; world.status = m; },
        getSelfPath: (p) => (p === 'navigation.position' ? world.position : undefined),
        getPath: () => world.vessels || {}, selfId: 'me', handleMessage() {}, subscriptionmanager: { subscribe() {} }
    };
    const brain = new Brain(app, config, {
        signalkProvider: {
            getVesselData: () => world.vessel, getNotifications: () => world.notifications,
            getCourseData: () => world.course || null, writePath() {}, _getSelfPath: () => undefined,
            isAnswered: (path) => (world.answered || []).includes(path)
        },
        memoryManager: {
            getContext: () => ({}), addAlert: (a) => { world.alerts.push(a); return a; }, wasRecentlySent: () => false,
            addNavigationEntry() {}
        },
        llm: { isConnected: () => true, processAlert: () => new Promise(() => {}), generateDualOutput: async () => { world.llm = (world.llm || 0) + 1; return { speech: 'cause', text: 'cause' }; } },
        voice: {
            speak: (text, o = {}) => { said.push([text, o.priority]); },
            announce: (text, priority) => { said.push([text, priority]); },
            canBeHeard: () => world.silent !== true
        },
        configManager: new ConfigManager(app, { language: 'en' }),
        logbookManager: { logAnalysis: async (type, data) => { logged.push([type, data]); } }
    });
    t.after(() => Object.values(brain.timers).forEach(timer => clearInterval(timer)));
    brain.state.started = true;
    brain.state.mode = 'sailing';
    brain.modeManager.setMode('sailing', 'user');
    return { brain, world, said, logged };
};

test('an alarm is said at once with its priority, even behind an alert the AI is rewording', async (t) => {
    const { brain, world, said } = setup(t);
    world.notifications = [
        { path: 'notifications.weather.fog', state: 'alert', message: 'Fog' },
        { path: 'notifications.navigation.anchor.drag', state: 'emergency', message: 'Anchor dragging' }
    ];
    brain.checkAlerts();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepStrictEqual(said, [['Alert: Anchor dragging', 'critical']]);
});

test('collision danger: everything said is text', async (t) => {
    const { brain, world, said } = setup(t);
    const heading = (value) => ({ value });
    world.vessel = { navigation: { position: { latitude: 46, longitude: -2 }, speedOverGround: 3, courseOverGroundTrue: 0 } };
    world.vessels = { other: { name: 'OTHER', navigation: {
        position: { value: { latitude: 46.01, longitude: -2 } }, speedOverGround: heading(3), courseOverGroundTrue: heading(Math.PI)
    } } };
    await brain.checkAIS();
    assert.strictEqual(said.length, 1);
    assert.strictEqual(typeof said[0][0], 'string');
    assert.strictEqual(said[0][1], 'critical');
});

test('depth: said when it gets worse, in the crew\'s language, without flapping', async (t) => {
    const { brain, world, said } = setup(t, { alerts: { depthWarn: 4, depthAlarm: 2 } });
    for (const depth of [5, 3.9, 4.1, 3.9, 1.9, 2.1, 1.9, 3, 5]) {
        world.vessel = { environment: { depth: { belowKeel: depth } } };
        await brain.checkDepthSafety();
    }
    assert.deepStrictEqual(said.map(s => s[1]), ['high', 'critical']);
    assert.match(said[0][0], /Shallow water, 3\.9/);
    assert.strictEqual(brain.state.depthAlertLevel, null);
});

test('weather: said first, then only when it gets worse and not more than every half hour', (t) => {
    const { brain } = setup(t);
    const weather = (force) => ({ assessment: { beaufort: { force }, alerts: [] } });
    const t0 = Date.now();
    const minutes = (m) => t0 + m * 60_000;
    assert.ok(brain.shouldAnnounceWeather(weather(3), t0));
    assert.ok(!brain.shouldAnnounceWeather(weather(3), minutes(40)));
    assert.ok(brain.shouldAnnounceWeather(weather(5), minutes(45)));
    assert.ok(!brain.shouldAnnounceWeather(weather(6), minutes(50)), 'too soon');
    assert.ok(brain.shouldAnnounceWeather(weather(6), minutes(80)), 'but not forgotten');
    assert.ok(!brain.shouldAnnounceWeather(weather(4), minutes(120)));
});

test('a lasting battery problem is reported and explained once', async (t) => {
    const { brain, world, said, logged } = setup(t);
    world.vessel = { electrical: { batteries: { house: { voltage: 11.5, current: null } } } };
    for (let i = 0; i < 5; i++) await brain.checkFailures();
    assert.deepStrictEqual([world.alerts.length, logged.length, world.llm, said.length], [1, 1, 1, 2]);
});

test('anchored without a position: the crew is told, and the alarm arms once it comes', (t) => {
    const { brain, world, said } = setup(t);
    brain.updateMode('anchored');
    assert.match(said[0][0], /not armed/);
    world.position = { value: { latitude: 46, longitude: -2 }, timestamp: new Date().toISOString() };
    brain.checkModeTransition();
    assert.ok(brain.anchorPlugin.isDropped());
    brain.anchorPlugin.anchorAlarm.stop();
});

test('anchor raised with the engine running: motoring', (t) => {
    const { brain, world } = setup(t);
    brain.state.mode = 'anchored';
    world.vessel = { propulsion: { main: { revolutions: 20 } } };
    brain.anchorPlugin._triggerModeChange('sailing');
    assert.strictEqual(brain.state.mode, 'motoring');
});

test('logbook statistics do not depend on the order of the entries', (t) => {
    const { brain } = setup(t);
    const entry = (hour, log, hours) => ({ datetime: `2026-07-04T${hour}:00:00Z`, log, engine: { hours } });
    const newestFirst = [entry('18', 1050, 12), entry('12', 1030, 11), entry('08', 1010, 10)];
    const stats = brain.calculateLogbookStatistics(newestFirst);
    assert.deepStrictEqual([stats.totalDistance, stats.engineHours], [40, 2]);
    assert.ok(stats.entryFrequency > 0);
});

test('unknown battery values are not a critical battery', (t) => {
    const { brain } = setup(t);
    assert.strictEqual(brain.getBatteryStatus(null, null), 'unknown');
    assert.strictEqual(brain.getBatteryStatus(12.7, null), 'good');
});

test('distress beacon: said at anchor too, repeated, again once located, cleared when gone', async (t) => {
    const { brain, world, said, logged } = setup(t);
    const written = [];
    brain.signalkProvider.writePath = (path, value) => written.push([path, value?.state ?? null]);
    brain.modeManager.setMode('anchored', 'user');
    brain.state.mode = 'anchored';
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const id = 'urn:mrn:imo:mmsi:972000001';
    world.vessel = { navigation: { position: { latitude: 46, longitude: -2 } } };
    world.vessels = { [id]: { navigation: {} }, 'urn:mrn:imo:mmsi:974000001': { navigation: { state: { value: 'default' } } } };

    await brain.checkAIS();
    await brain.checkAIS();
    assert.strictEqual(said.length, 1);
    assert.match(said[0][0], /position unknown/);
    assert.strictEqual(said[0][1], 'critical');
    world.vessels[id].navigation.position = { value: { latitude: 46.5, longitude: -2 } };
    await brain.checkAIS();
    assert.match(said[1][0], /at 30 point 02 miles/);
    for (let i = 0; i < 4; i++) { now += 121_000; await brain.checkAIS(); }
    assert.strictEqual(said.length, 3);
    assert.strictEqual(logged.length, 1);

    world.vessels = {};
    await brain.checkAIS();
    assert.deepStrictEqual(written.at(-1), ['notifications.ocearo-core.distress.972000001', null]);
});

test('distress beacon acknowledged on a display: no more reminders, but its position is still said', async (t) => {
    const { brain, world, said } = setup(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const id = 'urn:mrn:imo:mmsi:972000001';
    world.vessel = { navigation: { position: { latitude: 46, longitude: -2 } } };
    world.vessels = { [id]: { navigation: {} } };
    await brain.checkAIS();
    world.answered = ['notifications.ocearo-core.distress.972000001'];
    for (let i = 0; i < 3; i++) { now += 121_000; await brain.checkAIS(); }
    assert.strictEqual(said.length, 1);
    world.vessels[id].navigation.position = { value: { latitude: 46.5, longitude: -2 } };
    await brain.checkAIS();
    assert.strictEqual(said.length, 2);
});

for (const enabled of [true, false]) {
    test(`choosing "anchored" drops the anchor where the boat is and leaves it there (automatic mode ${enabled ? 'on' : 'off'})`, (t) => {
        const { brain, world } = setup(t, { autoMode: { enabled } });
        const anchor = brain.anchorPlugin.anchorState;
        const at = (latitude) => ({ value: { latitude, longitude: -1.2 }, timestamp: new Date().toISOString() });
        t.after(() => brain.anchorPlugin.anchorAlarm.stop());

        world.position = at(46.15);
        brain.updateMode('anchored');
        assert.strictEqual(anchor.position.latitude, 46.15);

        // Pressed again further away: the anchor has not moved
        world.position = at(46.1502);
        brain.updateMode('anchored');
        assert.strictEqual(anchor.position.latitude, 46.15);

        brain.updateMode('sailing');
        assert.strictEqual(anchor.isMonitoring(), false);
    });
}

test('already "anchored" with no anchor down: pressing it drops the anchor, or as soon as a position comes', (t) => {
    const { brain, world, said } = setup(t, { autoMode: { enabled: false } });
    t.after(() => brain.anchorPlugin.anchorAlarm.stop());
    brain.state.mode = 'anchored';
    brain.updateMode('anchored');
    brain.updateMode('anchored');
    assert.strictEqual(said.length, 1);

    world.position = { value: { latitude: 46.15, longitude: -1.2 }, timestamp: new Date().toISOString() };
    brain.checkModeTransition();
    assert.strictEqual(brain.anchorPlugin.anchorState.isMonitoring(), true);
});

/** Runs `check` every 15 s for `minutes`, on a clock of its own */
const watchFor = async (clock, minutes, check) => {
    for (let s = 0; s < minutes * 60; s += 15) {
        clock.now += 15_000;
        await check();
    }
};

test('a sounder or GPS gone silent is said once per loss under way, never alongside', async (t) => {
    const clock = { now: Date.now() };
    t.mock.method(Date, 'now', () => clock.now);
    const { brain, world, said } = setup(t);
    let alive = true;
    let stamp = 0;
    // The clock of the instruments is hours off: only its ticking counts
    brain.signalkProvider.getTimestamp = () => (alive ? `2020-01-01T00:00:${stamp++}Z` : `2020-01-01T00:00:${stamp}Z`);
    world.vessel = {
        navigation: { position: { latitude: 46, longitude: -2 }, speedOverGround: 3, courseOverGroundTrue: 0 },
        environment: { depth: { belowKeel: 12 } }
    };
    const checks = async () => { await brain.checkAIS(); await brain.checkDepthSafety(); };
    const expected = [brain.cm.t('ais.blind'), brain.cm.t('depth.lost')];

    await watchFor(clock, 5, checks);
    assert.deepStrictEqual(said, []);
    alive = false;
    await watchFor(clock, 90, checks);
    assert.deepStrictEqual(said.map(s => s[0]), expected);
    // The frozen values are not judged any more
    world.vessel.environment.depth.belowKeel = 1;
    await checks();
    assert.strictEqual(brain.state.depthAlertLevel, null);

    alive = true;
    await watchFor(clock, 1, checks);
    said.length = 0;
    brain.state.mode = 'moored';
    alive = false;
    await watchFor(clock, 30, checks);
    assert.deepStrictEqual(said, []);

    // Values withdrawn by the server (null) are a loss too
    brain.state.mode = 'sailing';
    world.vessel = { navigation: {}, environment: {} };
    await checks();
    assert.deepStrictEqual(said.map(s => s[0]), expected);
});

test('no position ever received: no loss to report', async (t) => {
    const { brain, said } = setup(t);
    await brain.checkAIS();
    await brain.checkDepthSafety();
    assert.deepStrictEqual(said, []);
});

test('the depth notification ends with the plugin', async (t) => {
    const { brain, world } = setup(t);
    const written = [];
    brain.signalkProvider.writePath = (path, value) => written.push(value?.state ?? null);
    world.vessel = { environment: { depth: { belowKeel: 1 } } };
    await brain.checkDepthSafety();
    await brain.stop();
    assert.deepStrictEqual(written, ['alarm', null]);
});

test('at anchor: the depth alarm ends when the water is back, and is given at the next low water', async (t) => {
    const { brain, world, said } = setup(t);
    let shown = null;
    brain.signalkProvider.writePath = (path, value) => { shown = value?.state ?? null; };
    brain.state.mode = 'anchored';
    const depth = async (belowKeel) => {
        world.vessel = { environment: { depth: { belowKeel } } };
        await brain.checkDepthSafety();
        return [shown, said.length];
    };
    assert.deepStrictEqual(await depth(2.4), ['alarm', 1]);
    assert.deepStrictEqual(await depth(2.9), ['alarm', 1]);
    assert.deepStrictEqual(await depth(5), [null, 1]);
    assert.deepStrictEqual(await depth(2.4), ['alarm', 2]);

    // Restarted at low water: shown again, not said again
    brain._clearDepthNotification();
    assert.deepStrictEqual(await depth(2.4), ['alarm', 2]);
});

test('at anchor: a warning about a low water to come stays until it is past', async (t) => {
    const { brain, world } = setup(t);
    let shown = null;
    brain.signalkProvider.writePath = (path, value) => { shown = value?.state ?? null; };
    brain.state.mode = 'anchored';
    const later = (h) => new Date(Date.now() + h * 3600e3);
    let tide = { current: { height: 5 }, next: { low: { height: 1, time: later(3) }, high: { time: later(9) } } };
    brain.tidesProvider = { getTideData: async () => tide };
    world.vessel = { environment: { depth: { belowKeel: 6 } } };
    await brain.checkDepthSafety();
    assert.strictEqual(shown, 'warn');
    await brain.checkDepthSafety();
    assert.strictEqual(shown, 'warn');
    tide = { current: { height: 5 }, next: { low: { height: 1, time: later(9) }, high: { time: later(3) } } };
    await brain.checkDepthSafety();
    assert.strictEqual(shown, null);
});

test('do not disturb "safety": a dangerous heel is said, the trim advice is not', async (t) => {
    const { brain, world, said } = setup(t);
    brain.isUnderway = () => true;
    world.vessel = { attitude: { roll: 38 }, heading: 0, speed: 6, wind: { speed: 28, direction: 150 } };
    brain.state.dnd = 'safety';
    await brain.analyzeSailing();
    assert.deepStrictEqual(said.map(s => s[1]), ['critical']);
    said.length = 0;
    brain._spokenLog.clear();
    brain.state.dnd = 'all';
    await brain.analyzeSailing();
    assert.deepStrictEqual(said, []);
});

test('an empty waste tank is good news, a full one is not', async (t) => {
    const { brain } = setup(t);
    const levels = { 'tanks.fuel': 0.05, 'tanks.blackWater': 0.05, 'tanks.wasteWater': 0.95 };
    brain.signalkProvider._getSelfBranch = (path) => (path in levels ? { 0: { currentLevel: levels[path] } } : undefined);
    const tanks = await brain.getTankLevels();
    assert.deepStrictEqual([tanks.fuel_0.status, tanks.blackWater_0.status, tanks.wasteWater_0.status], ['low', 'good', 'low']);
});

test('a safety check that keeps failing is said once, shown, and forgotten when it works again', async (t) => {
    const { brain, world, said } = setup(t);
    const read = brain.signalkProvider.getVesselData;
    brain.signalkProvider.getVesselData = () => { throw new Error('odd data'); };
    await brain.checkAIS();
    await brain.checkAIS();
    assert.deepStrictEqual(said, []);
    for (let i = 0; i < 4; i++) await brain.checkAIS();
    assert.deepStrictEqual(said, [['Warning: the collision watch no longer works. Watch the traffic.', 'critical']]);
    assert.match(world.pluginError, /"ais".*odd data/);
    assert.strictEqual(brain.watches().ais.ok, false);
    assert.deepStrictEqual(brain.speaks(), { alarms: true, collisions: false });

    brain.signalkProvider.getVesselData = read;
    await brain.checkAIS();
    assert.strictEqual(world.pluginError, null);
    assert.strictEqual(brain.watches().ais.ok, true);
    assert.deepStrictEqual(brain.speaks(), { alarms: true, collisions: true });
});

test('an alarm that cannot be analysed is said as it came, once, and does not hide the others', async (t) => {
    const { brain, world, said } = setup(t);
    const analyse = brain.alertAnalyzer.processAlert.bind(brain.alertAnalyzer);
    brain.alertAnalyzer.processAlert = async (n, ...rest) => {
        if (n.path.endsWith('bilge')) throw new Error('odd alarm');
        return analyse(n, ...rest);
    };
    world.notifications = [
        { path: 'notifications.bilge', state: 'alarm', message: 'Water in the bilge' },
        { path: 'notifications.navigation.anchor.drag', state: 'emergency', message: 'Anchor dragging' }
    ];
    await brain.checkAlerts();
    await brain.checkAlerts();
    assert.deepStrictEqual(said.map(([text]) => text).sort(), ['Alert: Anchor dragging', 'Water in the bilge']);
});

test('the displays are told when the voice does not say the alarms', (t) => {
    assert.strictEqual(setup(t, { alerts: { speakAlarms: false } }).brain.speaks().alarms, false);
    assert.strictEqual(setup(t, { alerts: { speakAlarms: false } }).brain.speaks().collisions, true);
    assert.strictEqual(setup(t, { ais: { enabled: false } }).brain.speaks().collisions, false);
    const { brain, world } = setup(t);
    world.silent = true;
    assert.deepStrictEqual(brain.speaks(), { alarms: false, collisions: false });
});

test('a new failure is said while the AI still explains the last one', async (t) => {
    const { brain, world, said } = setup(t);
    brain.llm.generateDualOutput = () => new Promise(() => {});
    brain.failurePredictor.explain = () => new Promise(() => {});
    world.vessel = { electrical: { batteries: { house: { voltage: 11 } } } };
    await brain.checkFailures();
    const before = said.length;
    assert.ok(before > 0);
    world.vessel = { ...world.vessel, propulsion: { main: { revolutions: 30, oilPressure: 20000 } } };
    await brain.checkFailures();
    assert.ok(said.length > before);
});

test('a dangerous heel is said while the sail analysis waits for the AI', async (t) => {
    const { brain, world, said } = setup(t);
    world.vessel = { wind: { speed: 10, direction: 0 }, speed: 5 };
    brain.sailSettingsAnalyzer.analyzeSailSettings = () => new Promise(() => {});
    brain.sailSettingsAnalyzer.urgentMessage = () => world.urgent;
    brain.analyzeSailing();
    await new Promise(resolve => setImmediate(resolve));
    world.urgent = 'Dangerous heel';
    brain.analyzeSailing();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(said, [['Dangerous heel', 'critical']]);
});
