/**
 * Analyses asked for by the crew: each one is said, and most are logged.
 * Every function takes the brain, the vessel data and the analysers' context.
 */
const { normaliseDestination } = require('../common');
const { formatStatusMessage } = require('./reports');

async function weather(brain, vesselData, context) {
    const weatherAnalysis = await brain.meteoAnalyzer.analyzeConditions(
        vesselData,
        context
    );
    brain.voice.speak(weatherAnalysis.analysis?.speech || weatherAnalysis.speech, { priority: 'high' });

    // Always log manual weather requests
    await brain.logAnalysisToLogbook('weather', {
        ...weatherAnalysis,
        manual: true,
        requestType: 'manual_weather_analysis'
    });

    return weatherAnalysis;
}

async function sail(brain) {
    // Alongside nothing is analysed: an old result would pass
    // for the current one
    const before = brain.state.lastSailAnalysis;
    await brain.analyzeSailing();

    const sailResult = brain.state.lastSailAnalysis === before ? null : brain.state.lastSailAnalysis;

    // Log manual sail analysis
    if (sailResult) {
        await brain.logAnalysisToLogbook('navigation', {
            ...sailResult,
            manual: true,
            requestType: 'manual_sail_analysis'
        });
    }

    if (!sailResult) {
        const fallback = {
            analysis: brain.cm.t('general.analysis_failed'),
            speech: brain.cm.t('general.analysis_failed'),
            timestamp: new Date().toISOString(),
            settings: { adjustments: [] },
            course: null
        };
        brain.voice.speak(fallback.speech, { priority: 'normal' });
        return fallback;
    }

    // Speak the sail analysis result
    const sailSpeech = sailResult.settings?.analysis?.speech || sailResult.course?.analysis?.speech;
    if (sailSpeech) {
        brain.voice.speak(sailSpeech, { priority: 'high' });
    }

    return sailResult;
}

async function alerts(brain) {
    const alerts = brain.memoryManager.getRecentAlerts(60);
    const summary = brain.alertAnalyzer.getAlertSummary(alerts);
    brain.voice.speak(summary, { priority: 'high' });

    // Log alert summary request
    await brain.logAnalysisToLogbook('safety', {
        summary: summary,
        alertCount: alerts.length,
        manual: true,
        requestType: 'manual_alert_summary'
    });

    return { alerts, summary };
}

async function racing(brain, vesselData) {
    const courseData = brain.signalkProvider.getCourseData();
    const racingResult = await brain.racingAnalyzer.analyze(vesselData, courseData);

    if (racingResult.speechText) {
        brain.voice.speak(racingResult.speechText, { priority: 'high' });
    }

    await brain.logAnalysisToLogbook('racing', {
        summary: racingResult.speechText || 'Racing tactical analysis',
        recommendations: racingResult.expertAdvice?.map(a => a.message),
        metrics: {
            bearing: racingResult.bearing,
            distanceNM: racingResult.distanceNM,
            vmgMark: racingResult.vmgMark,
            twaMark: racingResult.twaMark,
            efficiency: racingResult.efficiency
        },
        manual: true,
        requestType: 'manual_racing_analysis'
    });

    return racingResult;
}

async function route(brain, vesselData, context) {
    const position = normaliseDestination(vesselData.position);
    const weatherData = position && brain.weatherProvider
        ? await brain.weatherProvider.getWeatherData(position).catch(() => null)
        : null;
    const routeAnalysis = await brain.routePlanner.planRoute(vesselData, weatherData, {
        ...context,
        destination: brain._destination(context)
    });

    if (routeAnalysis.status === 'planned') {
        const message = routeAnalysis.analysis?.speech || brain.cm.t('route.planned', {
            distance: routeAnalysis.distanceNM,
            bearing: routeAnalysis.bearing,
            hours: routeAnalysis.etaHours
        });
        brain.voice.speak(message, { priority: 'high' });

        await brain.logAnalysisToLogbook('navigation', {
            summary: 'Route planned',
            distanceNM: routeAnalysis.distanceNM,
            etaHours: routeAnalysis.etaHours,
            manual: true,
            requestType: 'manual_route_analysis'
        });
    } else {
        brain.voice.speak(routeAnalysis.message, { priority: 'normal' });
    }

    return routeAnalysis;
}

async function ais(brain, vesselData) {
    // On request: the full picture, whatever the watch already announced
    // (and without touching its announcement cooldowns)
    const targets = brain.aisAnalyzer.analyzeTargets(vesselData);
    const risky = targets.filter(x => x.risk === 'danger' || x.risk === 'caution');
    const aisResult = {
        targets,
        totalInRange: targets.length,
        dangerCount: targets.filter(x => x.risk === 'danger').length,
        cautionCount: targets.filter(x => x.risk === 'caution').length,
    };
    let aisSpeech;
    if (aisResult.totalInRange === 0) {
        aisSpeech = brain.cm.t('ais.no_targets');
    } else {
        aisSpeech = brain.cm.t('ais.summary', {
            total: aisResult.totalInRange,
            danger: aisResult.dangerCount,
            caution: aisResult.cautionCount
        });
        const details = risky.slice(0, 2).map(x => brain.aisAnalyzer._buildAlertMessage(x));
        if (details.length) aisSpeech += ' ' + details.join(' ');
    }
    brain.voice.speak(aisSpeech, { priority: 'high' });
    return { ...aisResult, speech: aisSpeech };
}

async function status(brain) {
    const status = brain.getSystemStatus();
    const statusMessage = formatStatusMessage(status, brain.cm);
    brain.voice.speak(statusMessage, { priority: 'high' });

    // Log system status request
    await brain.logAnalysisToLogbook('maintenance', {
        summary: statusMessage,
        systemStatus: status,
        manual: true,
        requestType: 'manual_status_check'
    });

    return status;
}

async function logbook(brain, vesselData, context) {
    // Get recent logbook entries for analysis
    const entries = await brain.logbookManager.getAnalysisEntries();

    // Perform comprehensive logbook analysis
    const logbookAnalysis = await brain.logbook.analyze(entries, vesselData, context);

    // Speak the summary
    if (logbookAnalysis.speech) {
        brain.voice.speak(logbookAnalysis.speech, { priority: 'high' });
    }

    // Log the logbook analysis
    await brain.logAnalysisToLogbook('logbook_review', {
        ...logbookAnalysis,
        manual: true,
        requestType: 'manual_logbook_analysis',
        entriesAnalyzed: entries.length
    });

    return logbookAnalysis;
}

async function briefing(brain) {
    // Holistic situation report synthesising weather, tide, route and AIS.
    const briefing = await brain.generateSituationBriefing();
    if (briefing?.speech) {
        brain.voice.speak(briefing.speech, { priority: 'high' });
    }
    await brain.logAnalysisToLogbook('briefing', {
        summary: briefing?.text || briefing?.speech || '',
        manual: true,
        requestType: 'manual_situation_briefing'
    });
    return briefing || { speech: '', text: '' };
}

const REQUESTS = { weather, sail, alerts, racing, route, ais, status, logbook, briefing };

/**
 * @param {import('./index')} brain
 * @param {string} type  one of REQUESTS
 */
async function requestAnalysis(brain, type) {
    try {
        if (!Object.hasOwn(REQUESTS, type)) throw new Error(`Unknown analysis type: ${type}`);
        return await REQUESTS[type](brain, await brain.signalkProvider.getVesselData(), brain.context());
    } catch (error) {
        if (error.message.includes('LLM service not available')) {
            brain.app.debug(`Manual analysis ${type} skipped - LLM service not available`);
            brain.voice.speak(brain.cm.t('general.ai_unavailable'), { priority: 'high' });
            throw new Error('AI service unavailable', { cause: error });
        }
        brain.app.debug(`Manual analysis ${type} failed:`, error.message);
        brain.voice.speak(brain.cm.t('general.analysis_failed'));
        throw error;
    }
}

module.exports = { requestAnalysis };
