const { textUtils, finiteOrNull } = require('../common');
const { bearingBetween, distanceNM } = require('../common/geo');

/**
 * Assemble a unified situation snapshot from every available source
 * (vessel, wind, weather assessment, tide, AIS, destination, mode). Used to feed
 * the holistic copilot briefing. Cheap: reuses the last weather assessment when
 * available and never triggers an LLM call here.
 * @returns {Promise<object>}
 */
async function buildSituation(brain) {
    const vesselData = await brain.signalkProvider.getVesselData();
    const context = brain.context();

    // Tide (cached)
    let tide = null;
    try { tide = await brain.tidesProvider?.getTideData(); } catch { /* optional */ }

    // Weather + assessment, fresh: the forecast is cached by the provider
    // and assessConditions is pure, so this costs nothing. The last stored
    // analysis is only a fallback (it may date from before any data came in).
    let weatherData = null;
    let assessment = null;
    if (vesselData.position) {
        try {
            weatherData = await brain.weatherProvider.getWeatherData(vesselData.position);
            if (weatherData?.current) {
                assessment = brain.meteoAnalyzer.assessConditions(weatherData, tide, vesselData);
            }
        } catch { /* weather optional */ }
    }
    const last = brain.state.lastWeatherAnalysis;
    if (!assessment && last?.weatherData && last?.assessment) {
        weatherData = last.weatherData;
        assessment = last.assessment;
    }

    // AIS (fresh, pure computation)
    let ais = brain.state.lastAISCheck;
    let nearest = null;
    try {
        // Pure analysis: checkCollisionRisks would mark the targets as
        // announced and silence the automatic watch about them
        const targets = brain.aisAnalyzer.analyzeTargets(vesselData);
        const r = {
            targets,
            totalInRange: targets.length,
            dangerCount: targets.filter(x => x.risk === 'danger').length,
            cautionCount: targets.filter(x => x.risk === 'caution').length,
        };
        ais = { totalInRange: r.totalInRange, dangerCount: r.dangerCount, cautionCount: r.cautionCount };
        // Only name a target when its closest-point figures are actually
        // computable — otherwise the briefing reads "CPA 0 in 0 minutes",
        // which a small local model reports as an imminent collision.
        const usable = (r.targets || []).filter(
            x => Number.isFinite(x?.cpa) && Number.isFinite(x?.tcpa) && x.tcpa > 0
        );
        const t = usable.find(x => x.risk === 'danger') || usable[0];
        if (t) nearest = { name: t.name, cpa: t.cpa, tcpa: t.tcpa, bearing: t.bearing, role: t.role, rule: t.rule };
    } catch { /* AIS optional */ }

    // Destination / ETA
    let destination = null;
    const dest = brain._destination(context);
    if (dest && vesselData.position) {
        const distance = distanceNM(vesselData.position, dest);
        const bearing = Math.round(bearingBetween(vesselData.position, dest));
        const sog = vesselData.speed || 0;
        const etaHours = distance > 0 && sog > 0.5 ? distance / sog : null;
        destination = {
            name: dest.name,
            distanceNM: Math.round(distance * 10) / 10,
            bearing,
            etaHours: etaHours != null ? Math.round(etaHours * 10) / 10 : null
        };
    }

    const cur = weatherData?.current || {};
    const windDirection = finiteOrNull(vesselData.wind?.direction) ?? finiteOrNull(cur.windDirection);
    return {
        mode: brain.state.mode,
        vessel: { speed: vesselData.speed, heading: vesselData.heading, depth: vesselData.depth },
        wind: {
            speed: vesselData.wind?.speed ?? cur.windSpeed ?? null,
            cardinal: windDirection === null ? null : textUtils.bearingToCardinal(windDirection),
            gust: vesselData.wind?.gust ?? cur.windGust ?? null
        },
        weather: assessment ? {
            beaufortForce: assessment.beaufort?.force,
            seaState: assessment.seaState,
            waveHeight: cur.waveHeight,
            pressure: cur.pressure,
            pressureTrend: assessment.pressure?.trend,
            squallRisk: assessment.squallRisk,
            windAgainstTide: !!assessment.windAgainstTide?.danger,
            forecast6h: weatherData?.forecast?.hours6 ? {
                windMax: weatherData.forecast.hours6.windSpeedMax,
                waveMax: weatherData.forecast.hours6.waveHeightMax
            } : null
        } : null,
        tide: tide?.current ? {
            height: tide.current.height,
            tendency: tide.current.tendency,
            coefficient: tide.current.coefficient
        } : null,
        destination,
        ais: ais ? { ...ais, nearest } : null
    };
}

module.exports = { buildSituation };
