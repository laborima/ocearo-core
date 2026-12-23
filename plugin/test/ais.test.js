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

test('a vessel no longer heard is not a target', () => {
    assert.deepStrictEqual(analyze(vessel(towardsUs, new Date(Date.now() - 3600e3).toISOString())), []);
});

test('the magnetic course is used when there is no true one', () => {
    const own = { speedOverGround: 6 * KTS, courseOverGroundMagnetic: 0.1, magneticVariation: -0.1 };
    assert.strictEqual(analyze(vessel(towardsUs), own)[0].risk, 'danger');
});
