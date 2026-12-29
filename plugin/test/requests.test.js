const { test } = require('node:test');
const assert = require('node:assert');
const { setup } = require('./fixtures/boat');
const { buildSituation } = require('../src/brain/situation');
const { performStartupAnalysis } = require('../src/brain/startup');
const { formatStatusMessage, generateStartupReport, getBatteryLevels } = require('../src/brain/reports');

const POSITION = { latitude: 46, longitude: -2 };
const HOUR = 3600e3;
const entry = (hour, log, more = {}) => ({ datetime: `2026-07-04T${hour}:00:00Z`, log, ...more });

/** A boat at 5 knots with weather, tides, traffic, a logbook and the AI */
const sailing = (t) => {
    const boat = setup(t);
    const { brain, world } = boat;
    world.vessel = {
        position: POSITION, speed: 5, heading: 10, depth: 8, wind: { speed: 15, direction: 270, gust: 20 },
        navigation: { position: POSITION, speedOverGround: 2.6, courseOverGroundTrue: 0 },
        environment: { depth: { belowKeel: 8 } },
        electrical: { batteries: { house: { voltage: 11.9, current: { value: -5 }, capacity: { stateOfCharge: 0.15 } }, engine: { voltage: 12.8 }, spare: {} } }
    };
    world.vessels = { other: { name: 'OTHER', navigation: {
        position: { value: { latitude: 46.01, longitude: -2 } }, speedOverGround: { value: 3 }, courseOverGroundTrue: { value: Math.PI }
    } } };
    world.course = { nextPoint: { latitude: 46.5, longitude: -2, name: 'Port' } };
    const tide = {
        current: { height: 3, tendency: 'rising', coefficient: 80 },
        next: { high: { time: new Date(Date.now() + 2 * HOUR), height: 5.5, type: 'High' }, low: { time: new Date(Date.now() + 8 * HOUR), height: 1, type: 'Low' } }
    };
    brain.tidesProvider = { getTideData: async () => tide };
    brain.weatherProvider = { getWeatherData: async () => ({ current: { waveHeight: 1.2, pressure: 1012 }, forecast: { hours6: { windSpeedMax: 22, waveHeightMax: 2 } } }) };
    const assessment = { beaufort: { force: 4 }, seaState: 'moderate', windStrength: 'moderate', pressure: { trend: 'stable' }, squallRisk: 'high', trend: { overall: 'stable' }, alerts: [] };
    brain.meteoAnalyzer.assessConditions = () => assessment;
    brain.meteoAnalyzer.analyzeConditions = async () => ({ assessment, speech: 'Moderate breeze' });
    brain.memoryManager.getRecentAlerts = () => [];
    brain.memoryManager.getStatistics = () => ({});
    brain.logbookManager.isConnected = true;
    brain.logbookManager.store = { listResources: async () => ({}) };
    brain.logbookManager.getAnalysisEntries = async () => [entry('12', 1030, { engine: { hours: 11 } }), entry('08', 1010, { engine: { hours: 10 } })];
    Object.assign(brain.llm, {
        checkConnectionAsync: async () => true, generateCompletion: async () => 'A fine trip',
        generateBriefing: async (situation) => { world.situation = situation; return { speech: 'All is well', text: 'All is well' }; }
    });
    return boat;
};

test('every analysis asked for is said', async (t) => {
    const { brain, said } = sailing(t);
    brain.isUnderway = () => true;
    for (const type of ['weather', 'alerts', 'racing', 'route', 'ais', 'status', 'logbook', 'briefing']) {
        said.length = 0;
        assert.ok(await brain.requestAnalysis(type), type);
        assert.strictEqual(said.length, 1, type);
        assert.strictEqual(typeof said[0][0], 'string', type);
        assert.ok(said[0][0].length > 0, type);
    }
});

test('the traffic asked for names the vessel on a collision course, and leaves the watch to say it too', async (t) => {
    const { brain, said } = sailing(t);
    const result = await brain.requestAnalysis('ais');
    assert.deepStrictEqual([result.totalInRange, result.dangerCount], [1, 1]);
    assert.match(result.speech, /OTHER/);
    said.length = 0;
    await brain.safety.checkAIS();
    assert.strictEqual(said.length, 1);
});

test('sail advice alongside: said to be impossible, never an old result', async (t) => {
    const { brain, said } = sailing(t);
    brain.state.lastSailAnalysis = { settings: { analysis: { speech: 'old' } } };
    brain.state.mode = 'moored';
    const result = await brain.requestAnalysis('sail');
    assert.strictEqual(result.course, null);
    assert.strictEqual(said[0][0], brain.cm.t('general.analysis_failed'));
});

test('an analysis that is unknown, or needs an AI that is not there, is refused and said', async (t) => {
    const { brain, said } = sailing(t);
    await assert.rejects(brain.requestAnalysis('constructor'), /Unknown analysis type/);
    brain.llm.generateBriefing = async () => { throw new Error('LLM service not available'); };
    said.length = 0;
    await assert.rejects(brain.requestAnalysis('briefing'), /AI service unavailable/);
    assert.deepStrictEqual(said, [[brain.cm.t('general.ai_unavailable'), 'high']]);
});

test('the situation: weather, tide, destination and the vessel to watch', async (t) => {
    const { brain } = sailing(t);
    const situation = await buildSituation(brain);
    assert.deepStrictEqual(situation.destination, { name: 'Port', distanceNM: 30, bearing: 0, etaHours: 6 });
    assert.strictEqual(situation.wind.cardinal, 'W');
    assert.deepStrictEqual([situation.weather.beaufortForce, situation.weather.forecast6h.windMax, situation.tide.coefficient], [4, 22, 80]);
    assert.strictEqual(situation.ais.nearest.name, 'OTHER');
});

test('the situation with nothing connected is empty, not invented', async (t) => {
    const { brain } = setup(t);
    brain.weatherProvider = { getWeatherData: async () => { throw new Error('offline'); } };
    const { weather, tide, destination, wind, ais } = await buildSituation(brain);
    assert.deepStrictEqual([weather, tide, destination, wind.speed, wind.cardinal, ais.totalInRange], [null, null, null, null, null, 0]);
});

test('the startup report is said and logged once every six hours', async (t) => {
    const { brain, said, logged } = sailing(t);
    brain.isUnderway = () => true;
    await performStartupAnalysis(brain);
    assert.strictEqual(said.length, 1);
    assert.strictEqual(logged.length, 1);
    brain.state.dnd = 'safety';
    await performStartupAnalysis(brain);
    assert.strictEqual(said.length, 1, 'do not disturb');
});

test('the startup report names what needs care: an empty battery, a full waste tank', async (t) => {
    const { brain } = sailing(t);
    const batteryLevels = await getBatteryLevels(brain.signalkProvider);
    assert.deepStrictEqual(Object.keys(batteryLevels), ['house', 'engine']);
    assert.deepStrictEqual(batteryLevels.house, { voltage: 11.9, current: -5, capacity: 15, status: 'critical' });
    const report = generateStartupReport({
        batteryLevels, tides: await brain.tidesProvider.getTideData(), weather: { speech: 'Moderate breeze', assessment: { windStrength: 'moderate' } },
        tankLevels: { blackWater_0: { type: 'blackWater', level: 95, margin: 5, status: 'low' } },
        sailRecommendations: { adjustments: [{ priority: 'high', action: 'reef' }, { priority: 'low', action: 'nothing' }] }
    }, {}, brain.cm);
    for (const expected of [/Moderate breeze/, /5\.5m/, /reef/, /black water 95%/, /house 15% 11\.9V/]) assert.match(report.speech, expected);
    assert.doesNotMatch(report.speech, /engine|nothing/);
    assert.strictEqual(generateStartupReport({}, {}, brain.cm).confidence, 0.5);
});

test('the status says what is not working', (t) => {
    const { brain } = sailing(t);
    const status = { started: true, mode: 'sailing', alertsActive: 2, llmConnected: false, logbookConnected: false,
        ais: { totalInRange: 3, dangerCount: 1 }, weather: { beaufort: 4, seaState: 'moderate', trend: 'stable', squallRisk: 'high' } };
    const said = formatStatusMessage(status, brain.cm);
    for (const key of ['status.ai_offline', 'status.logbook_offline', 'status.squall_risk_high']) assert.ok(said.includes(brain.cm.t(key)), key);
});

test('the logbook tells the next trips how the last ones went', async (t) => {
    const { brain } = sailing(t);
    assert.strictEqual(brain.context().logbook.performanceBaseline, null);
    await brain.logbook.load();
    assert.strictEqual(brain.context().logbook.performanceBaseline.totalDistance, 20);
    brain.logbookManager.getAnalysisEntries = async () => { throw new Error('offline'); };
    await brain.logbook.load();
    assert.strictEqual((await brain.logbook.analyze([], {}, {})).summary, brain.cm.t('logbook.no_entries'));
});

test('the hourly entry keeps the figures known, and one entry only while the boat does not move', async (t) => {
    const { brain, world, logged } = sailing(t);
    await brain.createHourlyLogbookEntry();
    assert.deepStrictEqual([logged[0][0], logged[0][1].metrics.speed, logged[0][1].metrics.depth, logged[0][1].metrics.heading], ['hourly_entry', 5.1, 8, null]);
    world.vessel = { navigation: { speedOverGround: 0 } };
    await brain.createHourlyLogbookEntry();
    await brain.createHourlyLogbookEntry();
    assert.strictEqual(logged.length, 2);
});

test('a navigation point says what is known', async (t) => {
    const { brain, world, said } = sailing(t);
    world.vessel = { navigation: { speedOverGround: 2.6 }, environment: {} };
    await brain.performNavigationPoint();
    assert.match(said[0][0], /^SOG 5\.1 \w+$/);
    brain.state.dnd = 'safety';
    await brain.performNavigationPoint();
    assert.strictEqual(said.length, 1);
});

test('do not disturb ends by itself', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { brain } = sailing(t);
    brain.voice.setDnd = () => {};
    assert.throws(() => brain.setDnd('loud'), /Invalid/);
    brain.setDnd('safety', 30);
    assert.strictEqual(brain.getSystemStatus().dnd.mode, 'safety');
    t.mock.timers.tick(30 * 60_000);
    assert.deepStrictEqual(brain.getDndStatus(), { mode: 'off', until: null });
});

test('racing: the analysis and its timer run in that mode only', async (t) => {
    const { brain, said } = sailing(t);
    await brain.performRacingAdvice();
    assert.strictEqual(said.length, 0);
    brain.updateMode('racing');
    assert.ok(brain.timers.racingAdvice && brain.timers.sailAnalysis);
    await brain.performRacingAdvice();
    assert.ok(brain.state.lastRacingAdvice);
    brain.updateMode('moored');
    assert.ok(!brain.timers.racingAdvice && !brain.timers.sailAnalysis);
});

test('weather that gets worse is said and logged under way, nothing alongside', async (t) => {
    const { brain, said, logged } = sailing(t);
    await brain.updateWeather();
    assert.deepStrictEqual(said, [['Moderate breeze', undefined]]);
    await brain.updateWeather();
    assert.strictEqual(said.length, 1);
    brain.state.mode = 'moored';
    brain.state.lastWeatherAnalysis = null;
    await brain.updateWeather();
    assert.strictEqual(brain.state.lastWeatherAnalysis, null);
    assert.ok(logged.length <= 1);
});
