const { test } = require('node:test');
const assert = require('node:assert');
const ControllerManager = require('../src/controller');

const setup = (commander) => {
    const app = { debug() {}, error() {}, getDataDirPath: () => '/nonexistent', getSelfPath() {} };
    const controller = new ControllerManager(app, { controller: { enabled: false } });
    controller.commander = commander;
    return controller;
};
const never = () => new Promise(() => {});

test('disengaging goes out while another command is still unanswered', () => {
    let disengaged = 0;
    const controller = setup({ adjustHeading: never, disengage: async () => { disengaged++; } });
    controller._dispatch('headingPlus1');
    assert.strictEqual(controller._dispatch('headingPlus1'), null, 'dropped, not queued');
    controller._dispatch('disengage');
    assert.strictEqual(disengaged, 1);
});

test('a pilot that never answers does not block the next command for good', async () => {
    let sent = 0;
    const controller = setup({ adjustHeading: () => { sent++; return never(); } });
    controller._commandTimeoutMs = 10;
    await controller._dispatch('headingPlus1');
    controller._dispatch('headingPlus1');
    assert.strictEqual(sent, 2);
});

const AutopilotCommander = require('../src/controller/autopilot-commander');
const HEADING = 'navigation.headingMagnetic';
const seenAt = (value, ageMs) => ({ value, timestamp: new Date(Date.now() - ageMs).toISOString() });
const commanderWith = ({ heading, put }) => {
    const sent = [];
    const app = {
        debug() {}, error() {},
        getSelfPath: path => (path === HEADING ? heading : undefined),
        putSelfPath: (path, value, cb) => { sent.push(value); return put(value, cb); }
    };
    return { commander: new AutopilotCommander(app), sent };
};
const ok = async () => ({ state: 'COMPLETED', statusCode: 200 });
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

test('holding the heading uses a live compass only', async () => {
    const live = commanderWith({ heading: seenAt(1.2, 500), put: ok });
    await live.commander.holdCurrentHeading();
    assert.deepStrictEqual(live.sent, [1.2]);

    for (const heading of [seenAt(1.2, 60_000), seenAt(NaN, 0), { value: 1.2 }, undefined]) {
        const dead = commanderWith({ heading, put: ok });
        await assert.rejects(dead.commander.holdCurrentHeading(), /cannot hold/);
        assert.deepStrictEqual(dead.sent, []);
        assert.match(dead.commander.status().lastError, /cannot hold/);
    }
});

test('a refusal that comes after PENDING is reported', async () => {
    let answer;
    const { commander } = commanderWith({
        put: async (value, cb) => { answer = cb; return { state: 'PENDING', statusCode: 202 }; }
    });
    await commander.engage();
    assert.strictEqual(commander.status().lastError, null);
    answer({ state: 'COMPLETED', statusCode: 400, message: 'Did not receive change confirmation' });
    assert.match(commander.status().lastError, /confirmation/);
});

for (const nudgeFirst of [false, true]) {
    test(`a failed hold stays visible when an older nudge succeeds ${nudgeFirst ? 'before' : 'after'} it`, async () => {
        const nudge = deferred();
        const hold = deferred();
        const replies = [nudge.promise, hold.promise];
        const { commander } = commanderWith({ heading: seenAt(1.2, 0), put: () => replies.shift() });
        const controller = setup(commander);
        const first = controller._dispatch('headingPlus1');
        const second = controller._send('holdHeading', () => commander.holdCurrentHeading(), { force: true });

        const steps = [
            async () => { hold.resolve({ state: 'COMPLETED', statusCode: 400, message: 'refused' }); await second; },
            async () => { nudge.resolve({ state: 'COMPLETED', statusCode: 200 }); await first; }
        ];
        if (nudgeFirst) steps.reverse();
        for (const step of steps) await step();
        assert.strictEqual(controller._lastError, 'refused');
        assert.strictEqual(commander.status().lastError, 'refused');
    });
}
