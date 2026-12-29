const { generateStartupReport, getBatteryLevels, getTankLevels } = require('./reports');

/**
 * Perform comprehensive startup analysis
 */
async function performStartupAnalysis(brain) {
    if (!brain.state.started) return;
    if (brain.state.dnd !== 'off') return;
    // Alongside, a full spoken briefing on every server restart is both the
    // "too verbose in harbour" complaint and the single biggest CPU spike on
    // the Pi: each generation took 60-80s on llama3.2:1b, several per start,
    // some timing out. Nothing here is safety-critical at the dock.
    if (!brain.isUnderway()) {
        brain.app.debug('Moored — skipping startup analysis');
        return;
    }

    brain.app.debug('Starting comprehensive startup analysis');
    
    try {
        const vesselData = await brain.signalkProvider.getVesselData();
        const context = brain.context();
        const startupConfig = brain.config.startupAnalysis || {};
        
        const analysisResults = {
            weather: null,
            tides: null,
            sailRecommendations: null,
            tankLevels: null,
            batteryLevels: null
        };
        
        // Weather forecast analysis
        if (startupConfig.includeWeatherForecast !== false) {
            try {
                analysisResults.weather = await brain.meteoAnalyzer.analyzeConditions(vesselData, context);
                brain.app.debug('Startup weather analysis completed');
            } catch (error) {
                brain.app.debug('Startup weather analysis failed:', error.message);
            }
        }
        
        // Tide information
        if (startupConfig.includeTides !== false && brain.tidesProvider) {
            try {
                analysisResults.tides = await brain.tidesProvider.getTideData();
                brain.app.debug('Startup tide analysis completed');
            } catch (error) {
                brain.app.debug('Startup tide analysis failed:', error.message);
            }
        }
        
        // Sail recommendations
        if (startupConfig.includeSailRecommendations !== false && vesselData.speed > 0.5) {
            try {
                const windData = {
                    speed: vesselData.wind?.speed ?? 0,
                    direction: vesselData.wind?.direction,
                    gustSpeed: vesselData.wind?.gust
                };
                analysisResults.sailRecommendations = await brain.sailSettingsAnalyzer.analyzeSailSettings(
                    vesselData, windData, context
                );
                brain.app.debug('Startup sail analysis completed');
            } catch (error) {
                brain.app.debug('Startup sail analysis failed:', error.message);
            }
        }
        
        // Tank levels
        if (startupConfig.includeTankLevels !== false) {
            try {
                analysisResults.tankLevels = getTankLevels(brain.signalkProvider);
                brain.app.debug('Startup tank analysis completed');
            } catch (error) {
                brain.app.debug('Startup tank analysis failed:', error.message);
            }
        }
        
        // Battery levels
        if (startupConfig.includeBatteryLevels !== false) {
            try {
                analysisResults.batteryLevels = await getBatteryLevels(brain.signalkProvider);
                brain.app.debug('Startup battery analysis completed');
            } catch (error) {
                brain.app.debug('Startup battery analysis failed:', error.message);
            }
        }
        
        // Generate comprehensive startup report (template-based, always available)
        const startupReport = generateStartupReport(analysisResults, startupConfig, brain.cm);

        // Prefer a holistic, natural LLM situation briefing that synthesises
        // weather + tide + route + AIS; fall back to the template report.
        let spokenBriefing = null;
        try {
            const briefing = await brain.generateSituationBriefing();
            if (briefing?.speech) spokenBriefing = briefing.speech;
        } catch (error) {
            brain.app.debug('Startup situation briefing unavailable:', error.message);
        }

        // Speak the analysis if enabled
        if (startupConfig.speakAnalysis !== false) {
            const toSpeak = spokenBriefing || startupReport.speech;
            if (toSpeak) brain.voice.speak(toSpeak, { priority: 'normal' });
        }
        
        // Log startup analysis to logbook — but only once per 6 h window,
        // so repeated SignalK restarts don't each add a briefing entry.
        let recentStartupLogged = false;
        try {
            const since = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
            const recent = await brain.logbookManager.store.listResources({ startDate: since });
            recentStartupLogged = Object.values(recent)
                .some(meta => /^(startup|briefing)/i.test(meta.title || ''));
        } catch { /* index unavailable → log normally */ }

        if (!recentStartupLogged) {
            await brain.logAnalysisToLogbook('startup_analysis', {
                summary: startupReport.summary,
                confidence: startupReport.confidence,
                analysisResults,
                timestamp: new Date().toISOString(),
                manual: false,
                requestType: 'automatic_startup_analysis'
            });
        } else {
            brain.app.debug('Startup analysis not logged (already logged in the last 6 h)');
        }
        
        brain.app.debug('Comprehensive startup analysis completed');
        
    } catch (error) {
        brain.app.error(`Startup analysis encountered error: ${error.message}`);
    }
}

module.exports = { performStartupAnalysis };
