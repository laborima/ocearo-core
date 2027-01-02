const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanBoat, cleanVpp, createPolar, parsePolarFile } = require('../src/common/boat.cjs');
const BoatStore = require('../src/config/boat-store');
const ConfigManager = require('../src/config');
const SailCourse = require('../src/analyses/sailcourse');
const Racing = require('../src/analyses/racing');
const { VPP, PROFILE, BOAT } = require('./fixtures/profile');

const app = { debug() {}, error() {} };
const near = (a, b, d) => assert.ok(Math.abs(a - b) <= d, `${a} is not within ${d} of ${b}`);

test('profile: the draft is asked for, typing mistakes are refused, decimal commas read', () => {
    assert.deepStrictEqual(cleanBoat({ model: 'X' }).errors, ['draft']);
    assert.deepStrictEqual(cleanBoat({ draft: 190 }).errors, ['draft']);
    assert.deepStrictEqual(cleanBoat({ draft: 'deep' }).errors, ['draft']);
    assert.deepStrictEqual(cleanBoat({ draft: 1.2, length: 'ten' }).errors, ['length']);
    assert.deepStrictEqual(cleanBoat({ draft: 1, keel: 'lifting', draftUp: 2 }).errors, ['draftUp']);
    assert.strictEqual(cleanBoat({ draft: '1,22' }).boat.draft, 1.22);
    assert.strictEqual(cleanBoat({ draft: 1.2, draftUp: 0.5 }).boat.draftUp, null);
    assert.strictEqual(cleanBoat({ ...PROFILE, type: 'motor' }).boat.polar, null);
    assert.deepStrictEqual(cleanBoat({ ...PROFILE, polar: { vpp: {} } }).errors, ['polar']);
    assert.deepStrictEqual(cleanBoat(null).boat, null);
});

test('profile: checked twice, it stays the same', () => {
    assert.deepStrictEqual(cleanBoat(BOAT).boat, BOAT);
});

test('polar: a table with its best angles gives them back', () => {
    const polar = createPolar(cleanVpp(VPP));
    near(polar.speed(12, 90), 7.25, 1e-9);
    near(polar.speed(12, -90), 7.25, 1e-9);
    near(polar.upwind(12).twa, 41.2, 1e-9);
    near(polar.upwind(12).vmg, 4.34, 1e-9);
    near(polar.downwind(8).twa, 147.8, 1e-9);
    assert.strictEqual(polar.speed(12, 0), 0);
    assert.strictEqual(polar.speed(NaN, 90), null);
    assert.strictEqual(polar.upwind(0), null);
});

test('polar: a Bomea estimate stops at 52 and 150 degrees, the best angles stay plausible', () => {
    const table = Object.fromEntries(Object.entries(VPP).filter(([key]) => !/^(beat|run)_/.test(key)));
    const polar = createPolar(cleanVpp(table));
    for (const tws of [6, 12, 20]) {
        const { twa } = polar.upwind(tws);
        assert.ok(twa >= 38 && twa <= 52, `upwind ${twa}`);
        assert.ok(polar.downwind(tws).twa >= 135, `downwind ${polar.downwind(tws).twa}`);
    }
    near(polar.speed(12, 90), 7.25, 1e-9);
});

test('polar files: tables, Expedition lines and our own JSON; anything else is refused', () => {
    const table = parsePolarFile('twa/tws;0;6;10\n0;0;0;0\n45;0;4,5;5,5\n90;0;5;6,5\n150;0;4;5,5\n');
    assert.deepStrictEqual(table.speeds, [6, 10]);
    assert.deepStrictEqual(table['45'], [4.5, 5.5]);
    assert.deepStrictEqual(parsePolarFile('TWA\t6\t10\r\n90\t5\t6.5\r\n45\t4.5\t5.5\r\n')?.angles, [45, 90]);
    assert.deepStrictEqual(parsePolarFile('TWA 6 10\n45 4.5 5.5\n90 5 6.5')?.['90'], [5, 6.5]);
    const pairs = parsePolarFile('!Expedition polar\n6 45 4.5 90 5\n10 40 5 90 6.5\n');
    assert.deepStrictEqual(pairs.angles, [40, 45, 90]);
    assert.deepStrictEqual(pairs['90'], [5, 6.5]);
    near(pairs['40'][0], 4, 1e-9);
    assert.deepStrictEqual(parsePolarFile(JSON.stringify({ vpp: VPP })), cleanVpp(VPP));
    for (const bad of ['', 'hello', '{', 'a;b\nc;d', 'twa;6;10\n45;4', '<html>\n<body>', 'twa;6;10\n45;4;500\n90;5;6']) assert.strictEqual(parsePolarFile(bad), null, bad);
});

test('without a polar nothing is made up: no course to take, one thing to enter', async () => {
    const cm = new ConfigManager(app, { language: 'en' });
    assert.strictEqual(cm.polar(12, 90), null);
    assert.strictEqual(cm.getOptimalTWA(12), null);
    const llm = { isConnected: () => false };
    const course = await new SailCourse(app, {}, llm, cm).analyzeCourse({ heading: 0, speed: 5 }, 10, { speed: 12, direction: 10 }, {});
    assert.strictEqual(course.recommended.changeWorthwhile, false);
    assert.strictEqual(course.laylines, null);
    const under = { navigation: { headingTrue: 1, speedOverGround: 3 }, environment: { wind: { speedTrue: 6, angleTrueWater: 1 } } };
    const mark = { nextPoint: {}, bearing: 40, distanceNM: 2 };
    const racing = new Racing(app, {}, llm, cm, null);
    const result = await racing.analyze(under, mark);
    assert.strictEqual(result.status, 'no_polar');
    assert.match(result.speechText, /My boat/);

    // Entered while under way: the next advice has it
    cm.setBoat(BOAT);
    assert.deepStrictEqual(cm.getOptimalTWA(12), { upwind: 41, downwind: 150 });
    assert.ok((await racing.analyze(under, mark)).bestOption.vmgToMark > 0);
});

test('the profile survives a restart, a refused one changes nothing, a damaged file is ignored', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocearo-boat-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const errors = [];
    const server = { error: (m) => errors.push(m), getDataDirPath: () => dir };
    assert.strictEqual(new BoatStore(server).load(), null);
    new BoatStore(server).save(PROFILE);
    const store = new BoatStore(server);
    assert.deepStrictEqual(store.load(), BOAT);
    assert.deepStrictEqual(store.save({ draft: 0 }).errors, ['draft']);
    assert.deepStrictEqual(store.boat, BOAT);
    fs.writeFileSync(path.join(dir, 'ocearo-boat.json'), '{');
    assert.strictEqual(store.load(), null);
    assert.strictEqual(errors.length, 1);
});

test('the boat module is the same file as in ocearo-ui', (t) => {
    const display = path.join(__dirname, '../../../ocearo-ui/app/components/utils');
    if (!fs.existsSync(display)) return t.skip('ocearo-ui is not checked out next to this project');
    assert.strictEqual(fs.readFileSync(path.join(__dirname, '../src/common/boat.cjs'), 'utf8'), fs.readFileSync(path.join(display, 'boat.cjs'), 'utf8'));
});
