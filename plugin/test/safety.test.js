const { test } = require('node:test');
const assert = require('node:assert');
const { setup } = require('./fixtures/boat');

const settle = () => new Promise(resolve => setTimeout(resolve, 20));
/** A logbook server that never answers */
const never = () => new Promise(() => {});

test('the watch starts and speaks although the logbook does not answer', async (t) => {
    const { brain, world, said } = setup(t, { autoMode: { enabled: false }, mode: 'sailing' });
    brain.state.started = false;
    brain.logbookManager.getAnalysisEntries = never;
    brain.logbookManager.logAnalysis = never;
    world.vessel = { environment: { depth: { belowKeel: 1 } } };
    world.notifications = [{ path: 'notifications.bilge', state: 'alarm', message: 'Water in the bilge' }];
    t.after(() => { brain.safety.stop(); brain.anchorPlugin.stop(); });

    await brain.start();
    await settle();
    assert.deepStrictEqual(Object.keys(brain.safety.timers).sort(), ['aisCheck', 'alertCheck', 'depthCheck', 'failureCheck']);
    assert.ok(said.some(([text]) => /1\.0/.test(text)), 'depth');
    assert.ok(said.some(([text]) => /bilge/.test(text)), 'alarm');
    assert.deepStrictEqual(Object.keys(brain.watches()).sort(), ['ais', 'alerts', 'depth', 'failures']);
});

test('a logbook that does not answer does not stop the collision watch', async (t) => {
    const { brain, world, said } = setup(t);
    brain.logbookManager.logAnalysis = never;
    const crossing = (latitude) => ({ name: 'OTHER', navigation: {
        position: { value: { latitude, longitude: -2 } }, speedOverGround: { value: 3 }, courseOverGroundTrue: { value: Math.PI }
    } });
    world.vessel = { navigation: { position: { latitude: 46, longitude: -2 }, speedOverGround: 3, courseOverGroundTrue: 0 } };
    world.vessels = { first: crossing(46.01) };
    await brain.safety.checkAIS();
    world.vessels = { ...world.vessels, second: crossing(46.012) };
    await brain.safety.checkAIS();
    assert.strictEqual(said.length, 2);
});

test('checks turned off in the settings are not started', (t) => {
    const { brain } = setup(t, { ais: { enabled: false }, failurePrediction: { enabled: false }, schedules: { depthCheck: 5 } });
    t.after(() => brain.safety.stop());
    brain.safety.start();
    assert.deepStrictEqual(Object.keys(brain.safety.timers).sort(), ['alertCheck', 'depthCheck']);
    assert.strictEqual(brain.safety.schedules.depthCheck, 5000);
    brain.safety.stop();
    assert.deepStrictEqual(brain.safety.timers, {});
});
