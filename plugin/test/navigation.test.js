const { test } = require('node:test');
const assert = require('node:assert');
const { normaliseDestination } = require('../src/common');
const TidesProvider = require('../src/dataprovider/tides');
const WeatherProvider = require('../src/dataprovider/marineweather');
const RoutePlanner = require('../src/analyses/route');
const RacingAnalyzer = require('../src/analyses/racing');
const SailSettings = require('../src/analyses/sailsettings');
const MeteoAnalyzer = require('../src/analyses/meteo');
const ConfigManager = require('../src/config');

const { BOAT } = require('./fixtures/profile');

const app = { debug() {}, error() {}, getSelfPath() {} };
const cm = new ConfigManager(app, { language: 'en', boat: BOAT });
const llm = { isConnected: () => false };
const hours = (h) => new Date(Date.now() + h * 3600e3).toISOString();

test('tide: the tendency follows the next extreme, past ones are not "next"', () => {
    const tide = (high, low) => new TidesProvider(app, {})._transform({
        heightHigh: 5, timeHigh: hours(high), heightLow: 1, timeLow: hours(low)
    });
    assert.strictEqual(tide(2, 8).current.tendency, 'rising');
    assert.strictEqual(tide(8, 2).current.tendency, 'falling');
    const justAfterHigh = tide(-1, 5);
    assert.strictEqual(justAfterHigh.current.tendency, 'falling');
    assert.strictEqual(justAfterHigh.next.high, null);
    assert.strictEqual(tide(-1, -7).current.tendency, null);
});

test('forecast: read from the server\'s provider with our position; an outdated one is dropped', async () => {
    let asked;
    const getForecasts = async (position) => {
        asked = position;
        return [{ type: 'point', date: hours(1), wind: { speedTrue: 5 } }];
    };
    const weatherApi = { defaultProviderId: 'om', weatherProviders: new Map([['om', { methods: { getForecasts } }]]) };
    const provider = new WeatherProvider({ ...app, weatherApi }, {});
    const data = await provider.getWeatherData({ latitude: 47, longitude: -3 });
    assert.deepStrictEqual(asked, { latitude: 47, longitude: -3 });
    assert.ok(data.forecast.hours6.windSpeedMax > 9);
    provider._forecastCache.data[0].date = hours(-30);
    assert.strictEqual((await provider.getWeatherData({ latitude: 47, longitude: -3 })).forecast.hours6, null);
});

test('a destination is found in every shape it is stored in, Greenwich included', () => {
    const point = { latitude: 50, longitude: 0 };
    for (const shape of [point, { waypoint: point }, { position: point }, { waypoint: { position: point } }]) {
        assert.strictEqual(normaliseDestination(shape)?.longitude, 0);
    }
    assert.strictEqual(normaliseDestination({ waypoint: {} }), null);
});

test('route: the ETA uses the speed in knots it is given', async () => {
    const plan = await new RoutePlanner(app, {}, llm, cm).planRoute(
        { speed: 6, position: { latitude: 50, longitude: 0 } }, null,
        { destination: { waypoint: { latitude: 51, longitude: 0 } } });
    assert.strictEqual(plan.status, 'planned');
    assert.strictEqual(plan.etaHours, 10);
});

test('racing: no tactics without wind', async () => {
    const racing = new RacingAnalyzer(app, {}, llm, cm, null);
    const result = await racing.analyze({ navigation: { headingTrue: 1 } }, { nextPoint: {}, bearing: 40, distanceNM: 2 });
    assert.strictEqual(result.status, 'missing_data');
});

test('sail: apparent wind strengthens upwind, and a dangerous heel is said in words', () => {
    const sail = new SailSettings(app, {}, llm, cm);
    assert.strictEqual(sail.calculateApparentWind(5, 0, 10, 0).speed, 15);
    assert.strictEqual(sail.calculateApparentWind(5, 0, 10, 180).speed, 5);
    const message = sail.urgentMessage({ attitude: { roll: 38 } }, {});
    assert.ok(message && !message.includes('_'), message);
    assert.strictEqual(sail.urgentMessage({ attitude: { roll: 10 } }, {}), null);
});

test('weather: no window without a forecast, no gust alert in light air', () => {
    const meteo = new MeteoAnalyzer(app, {}, llm, null, null, cm);
    const none = { hours6: null, hours12: null, hours24: null };
    const assess = (windSpeed, windGust) => meteo.assessConditions({ current: { windSpeed, windGust }, forecast: none }, null, {});
    assert.strictEqual(assess(3, 6).weatherWindow.available, false);
    assert.strictEqual(assess(3, 6).gustRisk, 'low');
    assert.strictEqual(assess(15, 25).gustRisk, 'high');
});

test('polar: below the lightest wind of the table the boat slows down with it', () => {
    const lightest = cm.boat().polar.vpp.speeds[0];
    assert.strictEqual(cm.polar(0, 90), 0);
    assert.ok(cm.polar(lightest / 2, 90) < cm.polar(lightest, 90));
});

const D = Math.PI / 180;
const KN = 1 / 1.94384;
/** Racing advice for a boat in 12 knots of northerly, its mark at `bearing` */
const race = (heading, bearing) => {
    const racing = new RacingAnalyzer(app, { sailing: { useLLMAnalysis: false } }, llm, cm, null);
    const angle = heading > 180 ? 360 - heading : -heading;
    return racing.analyze(
        { navigation: { headingTrue: heading * D, courseOverGroundTrue: heading * D, speedOverGround: 6 * KN }, environment: { wind: { speedTrue: 12 * KN, angleTrueWater: angle * D } } },
        { nextPoint: { name: 'M' }, bearing, distanceNM: 3 });
};

test('racing: close-hauled on the right tack, no pinching and no tack onto the same tack', async () => {
    const best = (await race(44, 10)).bestOption;
    assert.deepStrictEqual([best.type, best.tacks], ['port_tack', 0]);
    const { expertAdvice, speechText } = await race(best.heading, 10);
    assert.deepStrictEqual(expertAdvice, []);
    assert.match(speechText, new RegExp(`${best.heading}`));

    const wrongTack = (await race(360 - best.heading, 10)).bestOption;
    assert.deepStrictEqual([wrongTack.heading, wrongTack.tacks], [best.heading, 1]);
    const text = (advice) => advice.map(a => a.message).join(' ');
    assert.match(text((await race(360 - best.heading, 10)).expertAdvice), /Tack recommended/);
    assert.ok(text((await race(30, 10)).expertAdvice).includes(cm.t('racing.advice.pinching')));
});

test('course: tack only onto the other tack, with the gain; the settings give the time it takes', async () => {
    const SailCourse = require('../src/analyses/sailcourse');
    const course = new SailCourse(app, { sailing: { useLLMAnalysis: false, tackPenalty: 40 } }, llm, cm);
    assert.deepStrictEqual(course.maneuverPenalty, { tack: 40, gybe: 30 });
    assert.strictEqual(new RacingAnalyzer(app, {}, llm, cm, null).tackPenalty, 45);
    const advise = async (heading) => (await course.analyzeCourse({ heading, speed: 3 }, 10, { speed: 12, direction: 0 }, {})).recommended;
    const { heading } = await advise(0);
    assert.strictEqual((await advise(heading)).changeWorthwhile, false, 'already on it');
    const tack = await advise(360 - heading);
    assert.deepStrictEqual([tack.recommendation.action, tack.changeWorthwhile], ['tack', true]);
    assert.match(tack.recommendation.message, /improvement \d/);
});

test('without the AI, the reef advice is said, not a sail plan made up from the wind angle', async () => {
    const LLM = require('../src/llm');
    const off = new LLM(app, { language: 'en', llm: { enabled: false } }, cm);
    const sail = new SailSettings(app, {}, off, cm);
    const { analysis } = await sail.analyzeSailSettings({ heading: 0, speed: 6 }, { speed: 28, direction: 150 }, {});
    assert.ok(analysis.includes(cm.t('sail.advice.reef_needed')), JSON.stringify(analysis));

    const meteo = new MeteoAnalyzer(app, {}, off, null, null, cm);
    const weather = { current: { windSpeed: 35, windDirection: 270 }, forecast: {} };
    const assessment = meteo.assessConditions(weather, null, {});
    const said = await meteo.generateAnalysis(weather, null, {}, {}, assessment);
    assert.ok(said.speech.length > 0 && assessment.expertAdvice.length > 0);
    assert.deepStrictEqual(said, meteo.getFallbackAnalysisText(weather, assessment));

    assert.strictEqual(off.getFallbackAlertMessage({ message: 'Hatch open', value: null }), 'Alert: Hatch open');
});

test('the tidal coefficient is read under either of its names', () => {
    const provider = new TidesProvider({ debug() {}, error() {} }, {});
    assert.equal(provider._transform({ coefficient: 78 }).current.coefficient, 78);
    assert.equal(provider._transform({ coeffNow: 95 }).current.coefficient, 95);
    assert.equal(provider._transform({}).current.coefficient, null);
});
