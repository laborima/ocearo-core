const { test } = require('node:test');
const assert = require('node:assert');
const colregs = require('../src/analyses/colregs');
const AISAnalyzer = require('../src/analyses/ais');

/** Far enough not to be the last moment: only who gives way */
const rightOfWay = (own, target, twd) => colregs.advise({ own, target, twd, cpaNm: 1, tcpaMin: 20 });

// A target `range` metres away on true bearing `brg` (degrees)
const at = (brg, range) => ({ x: range * Math.sin(brg * Math.PI / 180), y: range * Math.cos(brg * Math.PI / 180) });

test('rule 18: a sailing yacht keeps clear of a vessel engaged in fishing', () => {
    const r = rightOfWay(
        { course: 0, speed: 6, category: 'sail' },
        { ...at(30, 800), course: 300, speed: 3, category: 'fishing' }, 90);
    assert.strictEqual(r.ownRole, 'give-way');
    assert.strictEqual(r.rule, '18');
});

test('rule 18: a power-driven vessel keeps clear of us under sail', () => {
    const r = rightOfWay(
        { course: 0, speed: 6, category: 'sail' },
        { ...at(60, 900), course: 270, speed: 12, category: 'power' }, 90);
    assert.strictEqual(r.ownRole, 'stand-on');
    assert.strictEqual(r.reason, 'stand_on_from_power');
});

test('rule 12: port tack keeps clear of starboard tack, windward keeps clear on the same tack', () => {
    // Wind from the north. Heading 45 (wind on port bow) = port tack
    const portTack = rightOfWay(
        { course: 45, speed: 6, category: 'sail' },
        { ...at(90, 600), course: 315, speed: 6, category: 'sail' }, 0);
    assert.deepStrictEqual([portTack.ownRole, portTack.rule], ['give-way', '12a-i']);
    // Both on starboard tack (heading 315), target abeam to windward, same speed
    const leeward = rightOfWay(
        { course: 315, speed: 6, category: 'sail' },
        { ...at(45, 300), course: 315, speed: 6, category: 'sail' }, 0);
    assert.deepStrictEqual([leeward.ownRole, leeward.rule], ['stand-on', '12a-ii']);
});

test('rule 14 head-on and rule 15 crossing between power-driven vessels', () => {
    const headOn = colregs.advise({
        own: { course: 0, speed: 10, category: 'power' },
        target: { ...at(2, 2000), course: 180, speed: 10, category: 'power' },
        twd: null, cpaNm: 0.05, tcpaMin: 6,
    });
    assert.deepStrictEqual([headOn.ownRole, headOn.rule, headOn.action], ['both', '14', 'head_on_starboard']);
    const crossing = colregs.advise({
        own: { course: 0, speed: 10, category: 'power' },
        target: { ...at(45, 2000), course: 270, speed: 10, category: 'power' },
        twd: null, cpaNm: 0.1, tcpaMin: 6,
    });
    assert.deepStrictEqual([crossing.ownRole, crossing.rule, crossing.action], ['give-way', '15', 'give_way_starboard']);
});

test('rule 13: a faster vessel coming up from astern must keep clear', () => {
    const r = rightOfWay(
        { course: 0, speed: 5, category: 'sail' },
        { ...at(180, 500), course: 0, speed: 12, category: 'power' }, 90);
    assert.deepStrictEqual([r.ownRole, r.rule], ['stand-on', '13']);
});

test('rule 17: the stand-on vessel holds, gets ready, then must act', () => {
    const base = {
        own: { course: 0, speed: 6, category: 'sail' },
        target: { ...at(60, 900), course: 270, speed: 12, category: 'power' },
        twd: 90,
    };
    assert.strictEqual(colregs.advise({ ...base, cpaNm: 0.2, tcpaMin: 12 }).action, 'stand_on');
    assert.strictEqual(colregs.advise({ ...base, cpaNm: 0.2, tcpaMin: 6 }).action, 'stand_on_ready');
    const act = colregs.advise({ ...base, cpaNm: 0.05, tcpaMin: 3 });
    assert.deepStrictEqual([act.action, act.rule], ['stand_on_act', '17b']);
});

test('rule 19: no stand-on vessel in restricted visibility', () => {
    const r = colregs.advise({
        own: { course: 0, speed: 6, category: 'sail' },
        target: { ...at(30, 900), course: 270, speed: 12, category: 'power' },
        twd: 90, cpaNm: 0.1, tcpaMin: 5, visibilityNm: 0.5,
    });
    assert.deepStrictEqual([r.ownRole, r.rule, r.action], ['give-way', '19', 'restricted_visibility']);
});

test('categories: motor-sailing is power-driven; AIS status beats ship type', () => {
    assert.strictEqual(colregs.ownCategory({ navState: 'sailing', engineRunning: true }), 'power');
    assert.strictEqual(colregs.ownCategory({ navState: 'sailing' }), 'sail');
    assert.strictEqual(colregs.targetCategory({ navState: 'engaged in fishing', shipType: 36 }), 'fishing');
    assert.strictEqual(colregs.targetCategory({ shipType: 36 }), 'sail');
    assert.strictEqual(colregs.targetCategory({ shipType: 70 }), 'power');
});

test('AIS analysis: a fishing vessel ahead, spoken with the rule and the action', () => {
    const own = { latitude: 46.14, longitude: -1.2 };
    // 0.4 NM ahead slightly to starboard, crossing from starboard to port, 4 kn
    const tgt = { latitude: own.latitude + 0.4 / 60, longitude: own.longitude + 0.05 / 60 };
    const self = {
        navigation: {
            position: { value: own }, speedOverGround: { value: 6 / 1.94384 }, courseOverGroundTrue: { value: 0 },
            state: { value: 'sailing' },
        },
        environment: { wind: { directionTrue: { value: Math.PI / 2 } } },
    };
    const app = {
        selfId: 'urn:mrn:signalk:uuid:self',
        debug: () => {},
        getPath: (p) => (p === 'vessels' ? {
            'urn:mrn:signalk:uuid:self': self,
            'urn:mrn:imo:mmsi:228000001': {
                name: { value: 'LE PERTUIS' },
                navigation: {
                    position: { value: tgt }, speedOverGround: { value: 4 / 1.94384 },
                    courseOverGroundTrue: { value: 268 * Math.PI / 180 }, state: { value: 'engaged in fishing' },
                },
                design: { aisShipType: { value: { id: 30, name: 'Fishing' } } },
            },
        } : undefined),
        getSelfPath: (p) => p.split('.').reduce((o, k) => o?.[k], self),
    };
    const cm = { t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key) };
    const ais = new AISAnalyzer(app, {}, null, cm);
    const result = ais.checkCollisionRisks({ navigation: self.navigation });
    assert.strictEqual(result.totalInRange, 1, 'own vessel is not a target');
    const [t] = result.targets;
    assert.deepStrictEqual([t.category, t.role, t.rule], ['fishing', 'give-way', '18']);
    assert.ok(result.alerts.length === 1 && result.alerts[0].mmsi === 'urn:mrn:imo:mmsi:228000001');
    assert.deepStrictEqual([result.alerts[0].role, result.alerts[0].rule, result.alerts[0].action], ['give-way', '18', 'give_way_starboard']);
    assert.ok(result.alerts[0].message.length > 0);
    // Written for the logbook, spelled out for the voice
    assert.ok(result.alerts[0].speech.length > 0);
    // Same situation 15 s after it was said: within the cooldown, not repeated
    ais.markAnnounced(result.alerts);
    assert.strictEqual(ais.checkCollisionRisks({ navigation: self.navigation }).alerts.length, 0);
});

test('categories: a vessel at anchor, moored or aground is never asked to keep clear', () => {
    for (const navState of ['anchored', 'moored', 'aground', 'restricted manouverability']) {
        const category = colregs.targetCategory({ navState, shipType: 37 });
        const r = rightOfWay(
            { course: 0, speed: 6, category: 'sail' }, { ...at(-10, 500), course: 90, speed: 0, category }, 90);
        assert.strictEqual(r.ownRole, 'give-way', navState);
    }
    assert.strictEqual(colregs.targetCategory({ navState: 'trawling' }), 'fishing');
});

test('AIS analysis: a distress beacon gets no right of way', () => {
    const own = { latitude: 46.14, longitude: -1.2 };
    const target = (state) => ({
        navigation: {
            position: { value: { latitude: own.latitude + 0.3 / 60, longitude: own.longitude } },
            speedOverGround: { value: 0.3 }, courseOverGroundTrue: { value: Math.PI }, state: { value: state },
        },
    });
    const navigation = { position: { value: own }, speedOverGround: { value: 3 }, courseOverGroundTrue: { value: 0 } };
    const app = {
        selfId: 'self', debug() {}, getSelfPath() {},
        getPath: () => ({ 'urn:mrn:imo:mmsi:972123456': target(), 'urn:mrn:imo:mmsi:228000001': target('ais-sart') }),
    };
    const ais = new AISAnalyzer(app, {}, null, { t: key => key });
    const { alerts, targets } = ais.checkCollisionRisks({ navigation });
    assert.deepStrictEqual(targets.map(t => [t.category, t.role, t.rule]), [['distress', null, null], ['distress', null, null]]);
    assert.deepStrictEqual(alerts, [], 'announced by its own alarm, not as a collision risk');
});

test('distress beacons are found at any range, without a position, and a test is told apart', () => {
    const own = { latitude: 46, longitude: -2 };
    const vessels = {
        far: { mmsi: 'x', navigation: { position: { value: { latitude: 46.5, longitude: -2 } }, state: { value: 'ais-sart' } } },
        'urn:mrn:imo:mmsi:972000001': { navigation: {} },
        'urn:mrn:imo:mmsi:974000001': { navigation: { state: { value: 'default' } } },
        'urn:mrn:imo:mmsi:970000001': { navigation: { state: { value: 'ais-sart', timestamp: new Date(Date.now() - 3600e3).toISOString() } } },
        'urn:mrn:imo:mmsi:228000001': { navigation: { state: { value: 'motoring' } } },
    };
    const ais = new AISAnalyzer({ selfId: 'self', debug() {}, getPath: () => vessels }, {}, null, { t: k => k });
    const found = ais.findDistressBeacons({ navigation: { position: own } });
    assert.deepStrictEqual(found.map(b => [b.mmsi, b.range, b.bearing, b.test]), [
        ['far', 30.02, 0, false],
        ['urn:mrn:imo:mmsi:972000001', null, null, false],
        ['urn:mrn:imo:mmsi:974000001', null, null, true],
    ]);
});

// The same file as in ocearo-ui: the voice and the screen must agree
const CASES = require('./fixtures/colregs-cases.json');
test('shared cases: categories and beacons', () => {
    for (const c of CASES.categories) assert.strictEqual(colregs.targetCategory(c), c.category, JSON.stringify(c));
    for (const c of CASES.beacons) {
        assert.strictEqual(colregs.isDistressBeacon(c), c.distress, JSON.stringify(c));
        if (c.distress) assert.strictEqual(colregs.isBeaconTest(c), c.test, JSON.stringify(c));
    }
});
for (const c of CASES.encounters) {
    test(`shared case: ${c.name}`, () => {
        const { bearing, distanceM, ...target } = c.target;
        const r = colregs.advise({
            own: c.own, target: { ...target, ...at(bearing, distanceM) }, twd: c.twd,
            visibilityNm: c.visibilityNm, cpaNm: 0.2, tcpaMin: 10,
        });
        assert.deepStrictEqual([r.ownRole, r.rule, r.reason], [c.expect.ownRole, c.expect.rule, c.expect.reason]);
        if (c.expect.neverPort) assert.ok(['unknown_caution', 'restricted_visibility', 'give_way_slow'].includes(r.action), r.action);
    });
}

test('rule 12: without the wind, no sailing vessel is told to stand on', () => {
    // Bow to bow on opposite tacks: rule 15 would have said "stand on"
    const crossing = (twd) => colregs.advise({
        own: { course: 0, speed: 6, category: 'sail' },
        target: { x: -800, y: 1500, course: 125, speed: 6, category: 'sail' },
        twd, cpaNm: 0.05, tcpaMin: 6,
    });
    assert.deepStrictEqual([crossing(300).ownRole, crossing(300).rule], ['give-way', '12a-i']);
    const unknown = crossing(null);
    assert.deepStrictEqual([unknown.ownRole, unknown.rule, unknown.action], ['give-way', '12', 'unknown_caution']);
});

test('the collision calculation is the same file as in ocearo-ui', (t) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const pairs = [
        ['../src/analyses/collision.cjs', 'collision.cjs'],
        ['fixtures/colregs-cases.json', 'colregs-cases.json'],
    ];
    const display = path.join(__dirname, '../../../ocearo-ui/app/components/utils');
    if (!fs.existsSync(display)) return t.skip('ocearo-ui is not checked out next to this project');
    for (const [ours, theirs] of pairs) {
        assert.strictEqual(fs.readFileSync(path.join(__dirname, ours), 'utf8'), fs.readFileSync(path.join(display, theirs), 'utf8'), theirs);
    }
});
