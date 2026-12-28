const { test } = require('node:test');
const assert = require('node:assert');
const AISAnalyzer = require('../src/analyses/ais');

const KTS = 0.514444;
const now = () => new Date().toISOString();
const vessel = (nav, timestamp = now()) => ({
    name: 'OTHER',
    navigation: { position: { value: { latitude: 46.01, longitude: -2 }, timestamp }, ...nav }
});
const analyze = (other, own = { speedOverGround: 6 * KTS, courseOverGroundTrue: 0 }) => {
    const app = { debug() {}, error() {}, selfId: 'me', getSelfPath() {}, getPath: () => ({ me: {}, other }) };
    return new AISAnalyzer(app, {}, null, { t: (k) => k, language: 'en' })
        .analyzeTargets({ navigation: { position: { latitude: 46, longitude: -2 }, ...own } });
};
const towardsUs = { speedOverGround: { value: 6 * KTS }, courseOverGroundTrue: { value: Math.PI } };

test('a vessel coming at us is a danger', () => {
    assert.strictEqual(analyze(vessel(towardsUs))[0].risk, 'danger');
});

test('a missing speed or course gives no made-up collision', () => {
    for (const [target] of [analyze(vessel({ speedOverGround: { value: 6 * KTS } })), analyze(vessel(towardsUs), {})]) {
        assert.deepStrictEqual([target.risk, target.cpa, target.tcpa], ['safe', null, null]);
        assert.ok(target.range > 0);
    }
});

test('a stopped vessel without a course is a danger we keep clear of', () => {
    const [target] = analyze(vessel({ speedOverGround: { value: 0 } }));
    assert.strictEqual(target.risk, 'danger');
    assert.deepStrictEqual([target.role, target.reason], ['give-way', 'unknown_vessel']);
});

test('stopped ourselves without a course, we are not told to stand on', () => {
    const [target] = analyze(vessel({ ...towardsUs, navigationalStatus: undefined }), { speedOverGround: 0 });
    assert.deepStrictEqual([target.risk, target.role, target.reason], ['danger', 'give-way', 'unknown_vessel']);
});

test('a vessel no longer heard is not a target', () => {
    assert.deepStrictEqual(analyze(vessel(towardsUs, new Date(Date.now() - 3600e3).toISOString())), []);
});

test('the magnetic course is used when there is no true one', () => {
    const own = { speedOverGround: 6 * KTS, courseOverGroundMagnetic: 0.1, magneticVariation: -0.1 };
    assert.strictEqual(analyze(vessel(towardsUs), own)[0].risk, 'danger');
});

const TrafficGate = require('../src/analyses/ais-traffic');

/**
 * A vessel met on a collision course, scanned every 15 s from 20 minutes before
 * to the collision: the alerts said, as [tcpa, action, time]
 */
const encounter = (t, { category, course, speed = 12 }) => {
    let now = 1.8e12;
    t.mock.method(Date, 'now', () => now);
    const at = (kn, cog, hours) => ({
        latitude: 46 + kn * hours * Math.cos(cog * Math.PI / 180) / 60,
        longitude: -2 + kn * hours * Math.sin(cog * Math.PI / 180) / 60 / Math.cos(46 * Math.PI / 180)
    });
    const seen = (position, kn, cog, state) => ({ navigation: {
        position: { value: position, timestamp: new Date(now).toISOString() }, state: { value: state },
        speedOverGround: { value: kn * KTS }, courseOverGroundTrue: { value: cog * Math.PI / 180 }
    } });
    let vessels = {};
    const app = { debug() {}, error() {}, selfId: 'me', getSelfPath() {}, getPath: () => vessels };
    const ais = new AISAnalyzer(app, {}, null, { t: (k) => k, language: 'en' });
    const gate = new TrafficGate();
    const said = [];
    for (let s = -20 * 60; s < 0; s += 15, now += 15_000) {
        const own = at(6, 0, s / 3600);
        vessels = { other: seen(at(speed, course, s / 3600), speed, course, category) };
        const result = ais.checkCollisionRisks({ navigation: {
            position: own, speedOverGround: 6 * KTS, courseOverGroundTrue: 0
        } });
        const { alerts } = gate.update(result, now);
        ais.markAnnounced(alerts);
        for (const a of alerts) if (a.mmsi === 'other') said.push([a.tcpa, a.action, now]);
    }
    return said;
};
const wellSpaced = (said) => said.every(([, action, at], i) => i === 0 || action !== said[i - 1][1] || at - said[i - 1][2] >= 60_000);

test('stand-on vessel: getting ready, acting and the last minute are said, however often it was announced', (t) => {
    const said = encounter(t, { category: 'motoring', course: 270 });
    const actions = said.map(a => a[1]);
    assert.ok(actions.includes('stand_on_ready') && actions.includes('stand_on_act'), actions.join());
    assert.ok(said.at(-1)[0] <= 1.5, `last said at ${said.at(-1)[0]} min`);
    assert.ok(said.length <= 7 && wellSpaced(said), JSON.stringify(said));
});

test('give-way vessel: a last call before the collision', (t) => {
    const said = encounter(t, { category: 'fishing', course: 270, speed: 5 });
    assert.ok(said.some(([tcpa]) => tcpa < 4 && tcpa > 1.5), JSON.stringify(said));
    assert.ok(said.at(-1)[0] <= 1.5);
    assert.ok(said.length <= 7 && wellSpaced(said), JSON.stringify(said));
});

test('without engine data, the motoring mode makes us a power-driven vessel', () => {
    const category = (propulsion, mode) => {
        const ais = new AISAnalyzer({ debug() {}, getSelfPath: (p) => (p === 'propulsion' ? propulsion : undefined) }, {}, null, {});
        ais.getMode = () => mode;
        return ais._ownStatus().engineRunning;
    };
    assert.strictEqual(category(undefined, 'motoring'), true);
    assert.strictEqual(category(undefined, 'sailing'), false);
    // The engine itself says it is stopped: sails up, mode not changed yet
    assert.strictEqual(category({ main: { revolutions: { value: 0 } } }, 'motoring'), false);
});

test('two sailing vessels: the wind direction derived by the provider is used', () => {
    const sailing = vessel({ speedOverGround: { value: 6 * KTS }, courseOverGroundTrue: { value: 125 * Math.PI / 180 }, state: { value: 'sailing' } });
    const app = { debug() {}, error() {}, selfId: 'me', getSelfPath() {}, getPath: () => ({ other: sailing }) };
    const [target] = new AISAnalyzer(app, {}, null, { t: (k) => k }).analyzeTargets({
        navigation: { position: { latitude: 46, longitude: -1.99 }, speedOverGround: 6 * KTS, courseOverGroundTrue: 0 },
        wind: { direction: 300 }
    });
    assert.deepStrictEqual([target.role, target.rule], ['give-way', '12a-i']);
});
