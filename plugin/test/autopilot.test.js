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
