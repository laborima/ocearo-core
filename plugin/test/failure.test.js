const { test } = require('node:test');
const assert = require('node:assert');
const FailureAnalyzer = require('../src/analyses/failure');

const failures = () => new FailureAnalyzer({ debug: () => {}, error: () => {} }, {}, null, { t: (key) => key });
const check = (engine) => {
    const issues = [];
    const warnings = [];
    failures()._checkPropulsionSystems({ propulsion: { main: engine } }, issues, warnings);
    return issues.map(i => i.type);
};

test('no oil pressure is normal with the engine stopped', () => {
    assert.deepStrictEqual(check({ oilPressure: 0, revolutions: 0, state: 'stopped' }), []);
});

test('low oil pressure with the engine running is an issue', () => {
    assert.deepStrictEqual(check({ oilPressure: 50000, revolutions: 25 }), ['low_oil_pressure']);
    assert.deepStrictEqual(check({ oilPressure: 50000, state: 'started' }), ['low_oil_pressure']);
});

test('a battery swinging around the threshold is reported once', async () => {
    const analyzer = failures();
    const reported = async (...volts) => {
        let count = 0;
        for (const voltage of volts) {
            if ((await analyzer.analyzeSystems({ electrical: { batteries: { house: { voltage } } } })).isNew) count++;
        }
        return count;
    };
    assert.strictEqual(await reported(12.19, 12.21, 12.19, 12.21, 12.19), 1);
    assert.strictEqual(await reported(11.79), 1, 'it gets worse');
    assert.strictEqual(await reported(11.81, 11.79, 11.9), 0);
    assert.strictEqual(await reported(12.6, 12.1), 1, 'charged, then low again');
});
