const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const LogbookStore = require('../src/logbook/logbook-store');

const setup = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocearo-logbook-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const open = () => {
        const store = new LogbookStore({ debug() {}, error() {}, getDataDirPath: () => dir });
        store.init();
        return store;
    };
    return { open, base: path.join(dir, 'ocearo-logbook') };
};

test('an unreadable index is rebuilt from the entries', async (t) => {
    const { open, base } = setup(t);
    await open().addEntry({ text: 'Left La Rochelle', datetime: '2026-07-04T08:00:00Z' });
    fs.writeFileSync(path.join(base, 'index.json'), '{"trunc');
    const store = open();
    const entries = await store.getAllEntries();
    await store._writes;
    assert.deepStrictEqual(entries.map(e => e.text), ['Left La Rochelle']);
});

test('entries saved together are all indexed, whatever their date looks like', async (t) => {
    const { open } = setup(t);
    const store = open();
    await Promise.all([1, 'not a date', undefined, '2026-07-04T10:00:00+02:00']
        .map((datetime, i) => store.addEntry({ text: `entry ${i}`, datetime })));
    assert.strictEqual((await open().getAllEntries()).length, 4);
});

test('a day given as the end includes that day', async (t) => {
    const store = setup(t).open();
    await store.addEntry({ text: 'evening', datetime: '2026-07-04T20:00:00Z' });
    assert.strictEqual((await store.getAllEntries({ startDate: '2026-07-04', endDate: '2026-07-04' })).length, 1);
});

test('fuel: refills saved together are all kept, an unreadable log is set aside', async (t) => {
    const { open, base } = setup(t);
    const store = open();
    await Promise.all([10, 20, 30].map(liters => store.addFuelEntry({ liters })));
    assert.strictEqual((await store.getFuelEntries()).length, 3);
    fs.writeFileSync(path.join(base, 'fuel-log.json'), '[{');
    await store.addFuelEntry({ liters: 40 });
    assert.ok(fs.readdirSync(base).some(file => file.includes('unreadable')));
});

test('an entry id cannot leave the logbook folder', async (t) => {
    const store = setup(t).open();
    await assert.rejects(store.setResource('../../evil', { text: 'x' }));
    await assert.rejects(store.getResource('../index'));
});

test('an edited entry replaces the original', async (t) => {
    const { open } = setup(t);
    const store = open();
    const id = await store.addEntry({ text: 'Left La Rochele', datetime: '2026-07-04T08:00:00Z', depth: 6 });
    assert.strictEqual(await store.addEntry({ id, text: 'Left La Rochelle' }), id);
    const entries = await store.getAllEntries();
    assert.deepStrictEqual(entries.map(e => [e.text, e.depth]), [['Left La Rochelle', 6]]);
    assert.notStrictEqual(await store.addEntry({ id: 'unknown', text: 'other' }), 'unknown');
});
