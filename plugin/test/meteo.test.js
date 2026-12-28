const { test } = require('node:test');
const assert = require('node:assert');
const MeteoAnalyzer = require('../src/analyses/meteo');
const WeatherProvider = require('../src/dataprovider/marineweather');

const cm = { t: (key) => key };
const appWith = (self = {}) => ({
    debug: () => {}, error: () => {},
    getSelfPath: (p) => p.split('.').reduce((o, k) => o?.[k], self),
});
const meteo = (self) => new MeteoAnalyzer(appWith(self), {}, null, null, null, cm);
const KN = 1 / 1.94384;

test('gusts from the weather provider (windGust) count in the gust factor', () => {
    const a = meteo().assessConditions({ current: { windSpeed: 15, windGust: 27, windDirection: 270 } }, null, {});
    assert.ok(a.gustFactor > 1.7);
    assert.strictEqual(a.gustRisk, 'high');
});

test('sea state follows the WMO / Douglas scale', () => {
    const m = meteo();
    assert.strictEqual(m.assessSeaState(0.3), 'smooth');
    assert.strictEqual(m.assessSeaState(1.0), 'slight');
    assert.strictEqual(m.assessSeaState(1.5), 'moderate');
    assert.strictEqual(m.assessSeaState(3), 'rough');
    assert.strictEqual(m.assessSeaState(7), 'high');
});

test('wind against tide only when they really oppose each other', () => {
    // Wind from the west (blowing east), 20 kn
    const weather = { current: { windSpeed: 20, windDirection: 270 } };
    const ebbWest = { environment: { current: { value: { setTrue: 270 * Math.PI / 180, drift: 2 * KN } } } };
    const floodEast = { environment: { current: { value: { setTrue: 90 * Math.PI / 180, drift: 2 * KN } } } };
    assert.strictEqual(meteo(ebbWest).assessConditions(weather, null, {}).windAgainstTide.danger, true);
    assert.strictEqual(meteo(floodEast).assessConditions(weather, null, {}).windAgainstTide.danger, false);
    // No current published: no claim either way
    assert.strictEqual(meteo().assessConditions(weather, null, {}).windAgainstTide, null);
});

test('no point of sail without a wind direction', () => {
    const a = meteo().assessConditions({ current: { windSpeed: 12 } }, null, { heading: 90, speed: 5 });
    assert.strictEqual(a.sailing.pointOfSail, 'unknown');
});

test('forecast: chronological from the current hour; longitude 0 is a position', async () => {
    const provider = new WeatherProvider(appWith(), {});
    const now = Date.now();
    const hour = (h) => new Date(now + h * 3600e3).toISOString();
    const raw = { b: { date: hour(1), wind: { speedTrue: 6 } }, a: { date: hour(-3), wind: { speedTrue: 1 } }, c: { date: hour(0), wind: { speedTrue: 5 } } };
    const parsed = provider._upcoming(provider._parseForecastResponse(raw));
    assert.deepStrictEqual(parsed.map(e => Math.round(e.windSpeed)), [10, 12]);

    let called = null;
    const realFetch = global.fetch;
    global.fetch = async (url) => { called = url; return { ok: true, status: 200, json: async () => raw, headers: { get: () => null } }; };
    try {
        provider._serverUrl = 'http://127.0.0.1:3000';
        const data = await provider._fetchForecast({ latitude: 49.5, longitude: 0 });
        assert.ok(called && called.includes('lon=0'));
        assert.strictEqual(provider._upcoming(data).length, 2);
    } finally {
        global.fetch = realFetch;
    }
});

test('pressure: the noise of a quarter of an hour is not a front, a real fall is', () => {
    const trend = (from, to, minutes) => {
        const m = meteo();
        m._pressureHistory = [{ value: from, time: Date.now() - minutes * 60_000 }, { value: to, time: Date.now() }];
        return m.analyzePressureTrend().trend;
    };
    assert.strictEqual(trend(1015, 1014.7, 16), 'steady');
    assert.strictEqual(trend(1015, 1011, 30), 'falling_fast');
    assert.strictEqual(trend(1015, 1013, 90), 'falling_fast');
});

test('apparent wind is not the true wind under way', () => {
    // Motoring at 7 kn into 10 kn of wind: the masthead reads 17
    const wind = (sog) => new WeatherProvider(appWith({
        environment: { wind: { speedApparent: 17 * KN, angleApparent: 0 } }, navigation: { speedOverGround: sog * KN, headingTrue: 0 }
    }), {})._readSensorData();
    assert.strictEqual(Math.round(wind(7).windSpeed), 10);
    assert.strictEqual(Math.round(wind(0).windSpeed), 17);
});

test('barometer: the last three hours come from the server history after a start', async () => {
    const self = { environment: { outside: { pressure: 101000 } } };
    const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
    const queries = [];
    const withHistory = (api) => {
        const m = meteo(self);
        m.app.getHistoryApi = api;
        return m;
    };
    const m = withHistory(async () => ({
        getValues: async (query) => {
            queries.push(query);
            return { data: [[ago(170), 101600], [ago(120), null], [ago(90), 101300]] };
        }
    }));
    await m._recallPressure();
    await m._recallPressure();
    m._recordPressure(1010);
    assert.strictEqual(queries.length, 1);
    assert.ok(Number.isFinite(Date.parse(queries[0].from.toString())));
    assert.strictEqual(m.analyzePressureTrend().trend, 'falling_fast');

    // No plugin yet: nothing breaks, and it is asked again later
    let answers = false;
    const later = withHistory(async () => {
        if (!answers) throw new Error('No history api provider configured');
        return { getValues: async () => ({ data: [[ago(60), 101500]] }) };
    });
    await later._recallPressure();
    assert.strictEqual(later._pressureHistory.length, 0);
    answers = true;
    await later._recallPressure();
    assert.strictEqual(later._pressureHistory.length, 1);

    // A server without the API, and a boat without a barometer
    const old = meteo(self);
    await old._recallPressure();
    assert.strictEqual(old._pressureHistory.length, 0);
    const bare = meteo();
    bare.app.getHistoryApi = () => assert.fail('no sensor: nothing to ask');
    await bare._recallPressure();
});
