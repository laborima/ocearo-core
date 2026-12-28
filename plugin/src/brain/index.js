/**
 * Orchestrator Brain Module
 *
 * Central coordinator for scheduled analyses, alert processing,
 * AIS collision monitoring, barometric pressure watch, navigation
 * mode management, failure prediction, and AI-powered logbook integration.
 * Acts as the core of the AI Copilot.
 */
const { textUtils, finiteOrNull, normaliseDestination } = require('../common');
const AlertAnalyzer = require('../analyses/alert');
const MeteoAnalyzer = require('../analyses/meteo');
const SailCourseAnalyzer = require('../analyses/sailcourse');
const SailSettingsAnalyzer = require('../analyses/sailsettings');
const AISAnalyzer = require('../analyses/ais');
const FailurePredictor = require('../analyses/failure');
const RoutePlanner = require('../analyses/route');
const RacingAnalyzer = require('../analyses/racing');
const AnchorPlugin = require('../anchor/anchor-plugin');
const ModeManager = require('./mode-manager');
const AisTrafficGate = require('../analyses/ais-traffic');

/** Below these depths the crew is warned, then alarmed (metres, below the keel when known). */
const DEPTH_WARN_M = 3.0;
const DEPTH_ALARM_M = 2.5;
/** The depth must rise this much above a threshold before its alert ends (swell). */
const DEPTH_HYSTERESIS_M = 0.3;

/** An instrument silent for this long is lost: its last value is not judged any more. */
const DATA_LOST_MS = 60_000;

/** Least time before a lost sounder is said again. */
const DEPTH_LOST_REPEAT_MS = 30 * 60_000;
// A safety check that fails this many times in a row is said to be dead
const WATCH_FAILURES = 3;
const WATCH_REPEAT_MS = 30 * 60_000;

/** Tanks to be emptied: full is the problem, not empty. */
const WASTE_TANKS = ['wasteWater', 'blackWater'];

/** Least time between two weather announcements, and between two weather log entries. */
const WEATHER_REPEAT_MS = 30 * 60 * 1000;

/** A distress beacon is said this many times, this far apart */
const DISTRESS_REPEATS = 3;
const DISTRESS_REPEAT_MS = 2 * 60_000;

/** Signal K notification states → voice priorities. */
const VOICE_PRIORITY = { emergency: 'critical', alarm: 'high' };

/**
 * One run at a time: an LLM generation may outlast the period of the timer
 * that started it. A call made meanwhile gets the run in progress.
 */
const oneAtATime = (run) => {
    let running = null;
    return () => {
        running ??= Promise.resolve(run()).finally(() => { running = null; });
        return running;
    };
};

class OrchestratorBrain {
    constructor(app, config, components) {
        this.app = app;
        this.config = config;
        
        // Core components
        this.signalkProvider = components.signalkProvider;
        this.weatherProvider = components.weatherProvider;
        this.tidesProvider = components.tidesProvider;
        this.memoryManager = components.memoryManager;
        this.llm = components.llm;
        this.voice = components.voice;
        this.cm = components.configManager;
        
        // Logbook integration
        this.logbookManager = components.logbookManager;

        // Anchor plugin
        this.anchorPlugin = new AnchorPlugin(app, 'ocearo-core', config, this.cm);
        this.anchorPlugin.onModeChange(mode => {
            const motoring = mode === 'sailing' && this._engineRunning(this.signalkProvider.getVesselData());
            this.updateMode(motoring ? 'motoring' : mode);
        });
        // The crew said "anchored" before a position was known
        this._anchorToArm = false;

        // Startup mode, automatic departure and per-mode alert gating. With
        // autoMode disabled, the configured mode is used as before.
        this.autoMode = config.autoMode?.enabled !== false;
        this.modeManager = new ModeManager(config.autoMode || {});
        
        // Analysis modules — pass ConfigManager to all analyzers
        this.alertAnalyzer = new AlertAnalyzer(app, config, this.llm, this.memoryManager, this.cm);
        this.alertAnalyzer.getMode = () => this.state.mode;
        this.llm.getMode = () => this.state.mode;
        this.meteoAnalyzer = new MeteoAnalyzer(app, config, this.llm, 
            this.weatherProvider, this.tidesProvider, this.cm);
        this.sailCourseAnalyzer = new SailCourseAnalyzer(app, config, this.llm, this.cm);
        this.sailSettingsAnalyzer = new SailSettingsAnalyzer(app, config, this.llm, this.cm);
        this.aisAnalyzer = new AISAnalyzer(app, config, this.voice, this.cm);
        this.aisAnalyzer.getMode = () => this.state.mode;
        // Which collision alerts are said and logged (busy waters grouped)
        this.aisTraffic = new AisTrafficGate(config.ais?.traffic || {});
        this.failurePredictor = new FailurePredictor(app, config, this.llm, this.cm);
        this.routePlanner = new RoutePlanner(app, config, this.llm, this.cm);
        this.racingAnalyzer = new RacingAnalyzer(app, config, this.llm, this.cm, this.weatherProvider);
        
        // Scheduling intervals (ms)
        this.schedules = {
            alertCheck: (config.schedules?.alertCheck || 30) * 1000,
            weatherUpdate: (config.schedules?.weatherUpdate || 300) * 1000,
            sailAnalysis: (config.schedules?.sailAnalysis || 120) * 1000,
            aisCheck: (config.schedules?.aisCheck || 15) * 1000,
            failureCheck: (config.schedules?.failureCheck || 60) * 1000,
            depthCheck: (config.schedules?.depthCheck || 15) * 1000,
            modeCheck: 5 * 1000,
            navPoint: (config.schedules?.navPointMinutes || 30) * 60 * 1000,
            hourlyLogbook: 60 * 60 * 1000, // Fixed at 1 hour
            racingAdvice: (config.schedules?.racingAdviceMinutes || 10) * 60 * 1000
        };
        
        for (const task of ['checkAIS', 'updateWeather', 'analyzeSailing', 'checkFailures', 'checkDepthSafety']) {
            this[task] = oneAtATime(this[task].bind(this));
        }
        // A dangerous heel does not wait for the analysis in progress, which
        // may be a minute into the LLM
        const analyzeSailing = this.analyzeSailing;
        this.analyzeSailing = async () => {
            await this._sayUrgentSail();
            return analyzeSailing();
        };
        // Safety checks: name → { failures, lastSuccess, dead }
        this._watches = new Map();
        this._explaining = false;
        // Alerts being processed, by notification path
        this._alertsInProgress = new Set();

        // Weather the crew was last told about, and last logged
        this._announcedWeather = { assessment: null, at: 0 };
        this._loggedWeather = { signature: null, at: 0 };

        // Timers
        this.timers = {};

        // Logbook noise control: last time each AIS target's collision alarm was
        // logged (keyed by MMSI/name), and whether the last hourly entry was
        // written while stationary (to avoid one entry per hour all night at the dock).
        this._aisLogbookCooldown = new Map();
        this._aisLogbookCooldownMs = 30 * 60 * 1000;
        this._lastHourlyStationary = false;

        // State
        this.state = {
            mode: this.autoMode ? 'moored' : (config.mode || 'sailing'),
            modeSource: 'startup',
            lastWeatherAnalysis: null,
            lastSailAnalysis: null,
            lastAISCheck: null,
            lastFailureCheck: null,
            lastPressureTrend: null,
            alertsActive: 0,
            aisTargetsInRange: 0,
            started: false,
            depthAlertLevel: null,
            dnd: 'off',
            dndUntil: null
        };

        // Auto-revert timer for do-not-disturb
        this.dndTimer = null;

        // De-duplication of spoken recommendations: key → { signature, ts }.
        // Avoids repeating the same advice every analysis cycle (e.g. every 120 s).
        this._spokenLog = new Map();

        // Instruments the safety checks rely on: path → { timestamp, at }
        this._instruments = new Map();
        this._silentChecks = new Set();

        // Distress beacons being received: mmsi → { at, said, located }
        this._distress = new Map();
        this._announceRepeatMs = (config.alerts?.suppressionMinutes ?? 5) * 60_000;

        // Logbook memory — persistent context loaded from logbook on startup
        this.logbookMemory = {
            lastWeatherBaseline: null,
            performanceBaseline: null,
            recentAlertsSummary: null,
            keelPosition: null,
            loadedAt: null
        };
    }

    /**
     * Whether an instrument that used to answer has gone silent. Judged on the
     * timestamp changing, not on its age: the clock of the Pi may be wrong.
     * @param {string} path
     * @param {boolean} present  the server has a value for it now
     */
    _isSilent(path, present) {
        const now = Date.now();
        const timestamp = this.signalkProvider.getTimestamp?.(path);
        const known = this._instruments.get(path);
        if (present && (!known || !timestamp || timestamp !== known.timestamp)) {
            this._instruments.set(path, { timestamp, at: now });
            return false;
        }
        return !!known && now - known.at > DATA_LOST_MS;
    }

    /** Say once that a safety check lost its data; `silent` false re-arms it */
    _reportSilence(check, silent, repeatMs) {
        if (!silent) {
            this._silentChecks.delete(check);
        } else if (!this._silentChecks.has(check) && this._shouldSpeak(`lost:${check}`, check, repeatMs)) {
            // A contact that comes and goes is not said each time, only later
            this._silentChecks.add(check);
            this.voice.announce(this.cm.t(check), 'high', { safety: true });
        }
    }

    /** A safety check ran to its end */
    _watchOk(name) {
        const recovered = this._watches.get(name)?.dead;
        this._watches.set(name, { failures: 0, lastSuccess: new Date().toISOString(), dead: false });
        if (recovered && !this._deadWatches().length) this.app.setPluginStatus?.('Running');
    }

    /**
     * A safety check threw. Once may be odd data; in a row it no longer
     * watches anything, and the crew must know.
     */
    _watchFailed(name, error) {
        const watch = this._watches.get(name) || { failures: 0, lastSuccess: null, dead: false };
        watch.failures += 1;
        this._watches.set(name, watch);
        this.app.debug(`Safety check "${name}" failed (${watch.failures}): ${error.message}`);
        if (watch.dead || watch.failures < WATCH_FAILURES) return;
        watch.dead = true;
        const message = `Safety check "${name}" no longer works: ${error.message}`;
        this.app.error(message);
        this.app.setPluginError?.(message);
        // One that comes and goes is not said each time
        if (this._shouldSpeak(`watch:${name}`, name, WATCH_REPEAT_MS)) {
            this.voice.announce(this.cm.t(`watch.${name}`), 'critical', { safety: true });
        }
    }

    _deadWatches() {
        return [...this._watches].filter(([, watch]) => watch.dead).map(([name]) => name);
    }

    /**
     * What the crew really hears from here, for the displays: they sound the
     * alarms themselves when this is false.
     * @returns {{ alarms: boolean, collisions: boolean }}
     */
    speaks() {
        const heard = this.state.started && this.voice.canBeHeard();
        const dead = this._deadWatches();
        return {
            alarms: heard && this.alertAnalyzer.speaksAlarms() && !dead.includes('alerts'),
            collisions: heard && this.config.ais?.enabled !== false && !dead.includes('ais')
        };
    }

    /** Safety checks for /health: last time each one worked, and whether it still does */
    watches() {
        return Object.fromEntries([...this._watches].map(([name, { lastSuccess, dead }]) => [name, { ok: !dead, lastSuccess }]));
    }

    /**
     * Monitor depth and raise warnings/alarms with TTS guidance.
     * Uses the depth below the keel when available, else below the transducer.
     */
    async checkDepthSafety() {
        if (!this.state.started) return;

        try {
            await this._checkDepth();
            this._watchOk('depth');
        } catch (error) {
            this._watchFailed('depth', error);
        }
    }

    async _checkDepth() {
        const vesselData = await this.signalkProvider.getVesselData();
        const depth = vesselData?.environment?.depth;
        const live = (key) => {
            const read = typeof depth?.[key] === 'number' ? depth[key] : null;
            const silent = this._isSilent(`environment.depth.${key}`, read !== null);
            return { value: silent ? null : read, silent };
        };
        const belowKeel = live('belowKeel');
        const belowTransducer = live('belowTransducer');
        const value = belowKeel.value ?? belowTransducer.value;

        // Under way only: alongside, instruments are simply switched off. Not
        // often: in deep water a sounder loses the bottom for hours.
        const underway = this.modeManager.alertPolicy(this.state.mode).depth === 'continuous';
        const lost = value === null && (belowKeel.silent || belowTransducer.silent);
        this._reportSilence('depth.lost', underway && lost, DEPTH_LOST_REPEAT_MS);

        if (value === null) {
            return;
        }

        const warnThreshold = finiteOrNull(this.config.alerts?.depthWarn) ?? DEPTH_WARN_M;
        const alarmThreshold = finiteOrNull(this.config.alerts?.depthAlarm) ?? DEPTH_ALARM_M;

        const policy = this.modeManager.alertPolicy(this.state.mode);
        if (policy.depth === 'off') {
            // Alongside, low water under the keel is normal: nothing to say
            this._clearDepthNotification();
            return;
        }
        if (policy.depth === 'once') {
            await this._checkAnchoredDepth(value, warnThreshold, alarmThreshold);
            return;
        }
        const previous = this.state.depthAlertLevel;
        let level = null;
        if (value < alarmThreshold + (previous === 'alarm' ? DEPTH_HYSTERESIS_M : 0)) {
            level = 'alarm';
        } else if (value < warnThreshold + (previous !== null ? DEPTH_HYSTERESIS_M : 0)) {
            level = 'warn';
        }

        if (level === null) {
            this._clearDepthNotification();
        } else if (level !== previous) {
            const message = this.cm.t(`depth.${level}`, { depth: value.toFixed(1) });
            this._writeDepthNotification(level, message, value);
            // Said when it gets worse; coming back up from an alarm is no news
            if (previous !== 'alarm') {
                this.voice.announce(message, level === 'alarm' ? 'critical' : 'high', { safety: true });
            }
        }
    }

    _clearDepthNotification() {
        if (this.state.depthAlertLevel !== null) {
            this.signalkProvider.writePath(`notifications.${this.config.pluginId || 'ocearo-core'}.depth`, null);
            this.state.depthAlertLevel = null;
        }
    }

    _writeDepthNotification(level, message, value) {
        this.signalkProvider.writePath(
            `notifications.${this.config.pluginId || 'ocearo-core'}.depth`,
            {
                state: level,
                message,
                method: ['visual', 'sound'],
                timestamp: new Date().toISOString(),
                value
            }
        );
        this.state.depthAlertLevel = level;
    }

    /**
     * At anchor: one warning per anchorage, as early as the tide allows
     * ("at low water around 14:10, about 2.1 m will remain"), then one alarm if
     * the depth really goes under the alarm threshold. The flags live with the
     * anchor state, so a restart at anchor does not repeat them. Once the water
     * is back the notification ends, and the alarm is ready for the next low water.
     */
    async _checkAnchoredDepth(value, warnThreshold, alarmThreshold) {
        const anchorState = this.anchorPlugin.anchorState;
        const flags = anchorState.depthAlerts || {};

        if (!flags.alarm && value < alarmThreshold) {
            const message = this.cm.t('anchor.depthAlarm', { depth: value.toFixed(1) });
            this._writeDepthNotification('alarm', message, value);
            this.voice.announce(message, 'critical', { safety: true });
            anchorState.setDepthAlerts({ ...flags, warn: true, alarm: true });
            return;
        }
        if (value < alarmThreshold && this.state.depthAlertLevel !== 'alarm') {
            // Said before a restart: only shown again
            this._writeDepthNotification('alarm', this.cm.t('anchor.depthAlarm', { depth: value.toFixed(1) }), value);
            return;
        }
        const waterIsBack = value >= warnThreshold + DEPTH_HYSTERESIS_M;
        if (flags.alarm && waterIsBack) anchorState.setDepthAlerts({ ...flags, alarm: false });
        if (flags.warn && !(waterIsBack && this.state.depthAlertLevel !== null)) return;

        let tide = null;
        try {
            tide = await this.tidesProvider?.getTideData?.();
        } catch (error) {
            this.app.debug('Tide data unavailable for anchor depth check:', error.message);
        }
        const ahead = ModeManager.lowestDepthAhead(value, tide);
        if (flags.warn) {
            // The warning may be about a low water still to come
            if (this.state.depthAlertLevel === 'alarm' || !ahead || ahead.depth >= warnThreshold) this._clearDepthNotification();
            return;
        }
        let message = null;
        if (ahead && ahead.depth < warnThreshold) {
            const time = ahead.time.toLocaleTimeString(this.cm.language === 'en' ? 'en-GB' : 'fr-FR', { hour: '2-digit', minute: '2-digit' });
            message = this.cm.t('anchor.depthAtLowWater', { time, depth: Math.max(0, ahead.depth).toFixed(1) });
        } else if (value < warnThreshold) {
            message = this.cm.t('anchor.depthLow', { depth: value.toFixed(1) });
        }
        if (!message) return;

        this._writeDepthNotification('warn', message, value);
        this.voice.announce(message, 'normal', { safety: true });
        anchorState.setDepthAlerts({ ...flags, warn: true });
    }

    /**
     * Leave 'moored' once the boat really moves (see ModeManager).
     */
    checkModeTransition() {
        if (!this.state.started) return;
        try {
            if (this._anchorToArm && this.anchorPlugin.dropHere()) {
                this._anchorToArm = false;
                this.voice.announce(this.cm.t('anchor.armed'), 'high', { safety: true });
            }
            if (!this.autoMode) {
                this._watchOk('mode');
                return;
            }
            const vesselData = this.signalkProvider.getVesselData();
            const next = this.modeManager.observe({
                sogMs: vesselData?.navigation?.speedOverGround,
                position: vesselData?.navigation?.position,
                engineRunning: this._engineRunning(vesselData),
                now: Date.now()
            });
            if (next) this.updateMode(next, { source: 'auto' });
            this._watchOk('mode');
        } catch (error) {
            this._watchFailed('mode', error);
        }
    }

    _engineRunning(vesselData) {
        if (vesselData?.navigation?.state === 'motoring') return true;
        const engines = vesselData?.propulsion || {};
        return Object.values(engines).some(engine => {
            const rev = engine?.revolutions;
            const rpm = typeof rev === 'object' && rev !== null ? rev.value : rev;
            const state = typeof engine?.state === 'object' && engine.state !== null ? engine.state.value : engine?.state;
            return (Number.isFinite(rpm) && rpm > 0) || state === 'started';
        });
    }

    /**
     * Start orchestrator
     */
    async start() {
        if (this.state.started) {
            this.app.debug('Orchestrator already started');
            return;
        }
        
        this.app.debug('Starting Orchestrator Brain');
        this.state.started = true;
      
        // Load persistent context from logbook
        await this._loadLogbookMemory();

        // Start anchor plugin (loads persisted state, resumes monitoring if needed)
        this.anchorPlugin.start();

        if (this.autoMode) {
            const mode = this.modeManager.startupMode(this.anchorPlugin.anchorState.isMonitoring());
            this.state.mode = mode;
            this.state.modeSource = 'startup';
            this.modeManager.setMode(mode, 'startup');
            this.app.debug(`Startup mode: ${mode}`);
        }

        // Initialize components
        this.initializeSchedules();
        
        // Perform initial analyses
        await this.performInitialChecks();
        
        // Log startup to logbook
        await this.logSystemEvent('startup', {
            summary: 'System started',
            mode: this.state.mode,
            boat: this.cm?.boatValue('name', 'unknown'),
            confidence: 1.0
        });
        
        // Announce startup via ConfigManager
        const greeting = this.cm ? this.cm.getStartupMessage() : 'System ready.';
        this.voice.speak(greeting);
        
        // Schedule startup analysis if enabled
        if (this.config.startupAnalysis?.enabled !== false) {
            const delayMs = (this.config.startupAnalysis?.delaySeconds || 20) * 1000;
            this.timers.startupAnalysis = setTimeout(() => {
                this.performStartupAnalysis().catch(error => {
                    this.app.debug('Startup analysis failed:', error.message);
                });
            }, delayMs);
        }
    }

    /**
     * Stop orchestrator
     */
    async stop() {
        this.app.debug('Stopping Orchestrator Brain');
        this.state.started = false;
        
        // Clear all timers
        Object.values(this.timers).forEach(timer => clearInterval(timer));
        this.timers = {};
        if (this.dndTimer) {
            clearTimeout(this.dndTimer);
            this.dndTimer = null;
        }
        
        // Nobody would clear these alarms any more
        this._checkDistressBeacons([]);
        this._clearDepthNotification();

        // Stop anchor plugin
        this.anchorPlugin.stop();

        // The memory is persisted by the MemoryManager's own stop()

        // Log shutdown to logbook
        await this.logSystemEvent('shutdown', {
            summary: 'System shutdown',
            confidence: 1.0
        });
        
        // Announce shutdown via ConfigManager
        const farewell = this.cm ? this.cm.getShutdownMessage() : 'Shutting down.';
        this.voice.speak(farewell);
    }

    /**
     * Initialize scheduled tasks
     */
    initializeSchedules() {
        // Alert monitoring
        this.timers.alertCheck = setInterval(() => {
            this.checkAlerts();
        }, this.schedules.alertCheck);

        // Depth safety monitoring
        this.timers.depthCheck = setInterval(() => {
            this.checkDepthSafety();
        }, this.schedules.depthCheck);

        // Automatic departure from 'moored', and an anchor waiting for a position
        this.timers.modeCheck = setInterval(() => {
            this.checkModeTransition();
        }, this.schedules.modeCheck);
        
        // Weather updates
        this.timers.weatherUpdate = setInterval(() => {
            this.updateWeather();
        }, this.schedules.weatherUpdate);
        
        // Sail analysis - only while under way
        if (!this.modeManager.isStationary(this.state.mode)) {
            this.timers.sailAnalysis = setInterval(() => {
                this.analyzeSailing();
            }, this.schedules.sailAnalysis);
        }
        
        // Memory persistence is scheduled by the MemoryManager itself

        // AIS collision monitoring (every 15 seconds by default)
        if (this.config.ais?.enabled !== false) {
            this.timers.aisCheck = setInterval(() => {
                this.checkAIS();
            }, this.schedules.aisCheck);
        }

        // Failure prediction monitoring
        if (this.config.failurePrediction?.enabled !== false) {
            this.timers.failureCheck = setInterval(() => {
                this.checkFailures();
            }, this.schedules.failureCheck);
        }
        
        // Navigation point updates (every 30 minutes by default)
        this.timers.navPoint = setInterval(() => {
            this.performNavigationPoint();
        }, this.schedules.navPoint);
        
        // Hourly logbook entries
        if (this.config.schedules?.hourlyLogbook !== false) {
            this.timers.hourlyLogbook = setInterval(() => {
                this.createHourlyLogbookEntry();
            }, this.schedules.hourlyLogbook);
        }

        // Racing advice timer — only started when mode is racing
        if (this.state.mode === 'racing') {
            this._startRacingTimer();
        }
    }

    /**
     * Start the periodic racing advice timer.
     * @private
     */
    _startRacingTimer() {
        if (this.timers.racingAdvice) return;
        this.timers.racingAdvice = setInterval(() => {
            this.performRacingAdvice();
        }, this.schedules.racingAdvice);
        this.app.debug('Racing advice timer started');
    }

    /**
     * Stop the periodic racing advice timer.
     * @private
     */
    _stopRacingTimer() {
        if (this.timers.racingAdvice) {
            clearInterval(this.timers.racingAdvice);
            delete this.timers.racingAdvice;
            this.app.debug('Racing advice timer stopped');
        }
    }


    /**
     * Perform comprehensive startup analysis
     */
    async performStartupAnalysis() {
        if (!this.state.started) return;
        if (this.state.dnd !== 'off') return;
        // Alongside, a full spoken briefing on every server restart is both the
        // "too verbose in harbour" complaint and the single biggest CPU spike on
        // the Pi: each generation took 60-80s on llama3.2:1b, several per start,
        // some timing out. Nothing here is safety-critical at the dock.
        if (!this.isUnderway()) {
            this.app.debug('Moored — skipping startup analysis');
            return;
        }

        this.app.debug('Starting comprehensive startup analysis');
        
        try {
            const vesselData = await this.signalkProvider.getVesselData();
            const context = this._enrichedContext();
            const startupConfig = this.config.startupAnalysis || {};
            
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
                    analysisResults.weather = await this.meteoAnalyzer.analyzeConditions(vesselData, context);
                    this.app.debug('Startup weather analysis completed');
                } catch (error) {
                    this.app.debug('Startup weather analysis failed:', error.message);
                }
            }
            
            // Tide information
            if (startupConfig.includeTides !== false && this.tidesProvider) {
                try {
                    analysisResults.tides = await this.tidesProvider.getTideData();
                    this.app.debug('Startup tide analysis completed');
                } catch (error) {
                    this.app.debug('Startup tide analysis failed:', error.message);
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
                    analysisResults.sailRecommendations = await this.sailSettingsAnalyzer.analyzeSailSettings(
                        vesselData, windData, context
                    );
                    this.app.debug('Startup sail analysis completed');
                } catch (error) {
                    this.app.debug('Startup sail analysis failed:', error.message);
                }
            }
            
            // Tank levels
            if (startupConfig.includeTankLevels !== false) {
                try {
                    analysisResults.tankLevels = await this.getTankLevels();
                    this.app.debug('Startup tank analysis completed');
                } catch (error) {
                    this.app.debug('Startup tank analysis failed:', error.message);
                }
            }
            
            // Battery levels
            if (startupConfig.includeBatteryLevels !== false) {
                try {
                    analysisResults.batteryLevels = await this.getBatteryLevels();
                    this.app.debug('Startup battery analysis completed');
                } catch (error) {
                    this.app.debug('Startup battery analysis failed:', error.message);
                }
            }
            
            // Generate comprehensive startup report (template-based, always available)
            const startupReport = this.generateStartupReport(analysisResults, startupConfig);

            // Prefer a holistic, natural LLM situation briefing that synthesises
            // weather + tide + route + AIS; fall back to the template report.
            let spokenBriefing = null;
            try {
                const briefing = await this.generateSituationBriefing();
                if (briefing?.speech) spokenBriefing = briefing.speech;
            } catch (error) {
                this.app.debug('Startup situation briefing unavailable:', error.message);
            }

            // Speak the analysis if enabled
            if (startupConfig.speakAnalysis !== false) {
                const toSpeak = spokenBriefing || startupReport.speech;
                if (toSpeak) this.voice.speak(toSpeak, { priority: 'normal' });
            }
            
            // Log startup analysis to logbook — but only once per 6 h window,
            // so repeated SignalK restarts don't each add a briefing entry.
            let recentStartupLogged = false;
            try {
                const since = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
                const recent = await this.logbookManager.store.listResources({ startDate: since });
                recentStartupLogged = Object.values(recent)
                    .some(meta => /^(startup|briefing)/i.test(meta.title || ''));
            } catch { /* index unavailable → log normally */ }

            if (!recentStartupLogged) {
                await this.logAnalysisToLogbook('startup_analysis', {
                    summary: startupReport.summary,
                    confidence: startupReport.confidence,
                    analysisResults,
                    timestamp: new Date().toISOString(),
                    manual: false,
                    requestType: 'automatic_startup_analysis'
                });
            } else {
                this.app.debug('Startup analysis not logged (already logged in the last 6 h)');
            }
            
            this.app.debug('Comprehensive startup analysis completed');
            
        } catch (error) {
            this.app.error(`Startup analysis encountered error: ${error.message}`);
        }
    }

    /**
     * Perform initial system checks
     */
    async performInitialChecks() {
        try {
            // Get initial vessel data
            const vesselData = await this.signalkProvider.getVesselData();

            // Initial weather check (non-blocking)
            this.updateWeather().catch(error => {
                this.app.debug('Initial weather check failed, continuing:', error.message);
            });

            // Check for any existing alerts (non-blocking)
            this.checkAlerts().catch(error => {
                this.app.debug('Initial alert check failed, continuing:', error.message);
            });

            // Initial sail analysis if underway (non-blocking)
            if (vesselData.speed > 1) {
                this.analyzeSailing().catch(error => {
                    this.app.debug('Initial sail analysis failed, continuing:', error.message);
                });
            }

            // Initial AIS scan (non-blocking)
            if (this.config.ais?.enabled !== false) {
                this.checkAIS().catch(error => {
                    this.app.debug('Initial AIS scan failed, continuing:', error.message);
                });
            }

            // Initial failure prediction check (non-blocking)
            if (this.config.failurePrediction?.enabled !== false) {
                this.checkFailures().catch(error => {
                    this.app.debug('Initial failure check failed, continuing:', error.message);
                });
            }
        } catch (error) {
            this.app.debug('Initial vessel data fetch failed, skipping initial checks:', error.message);
        }
    }

    /**
     * Check for potential system failures
     */
    async checkFailures() {
        if (!this.state.started) return;

        try {
            const vesselData = await this.signalkProvider.getVesselData();
            const result = await this.failurePredictor.analyzeSystems(vesselData);

            this.state.lastFailureCheck = result;
            this._watchOk('failures');

            // This runs every minute for as long as the problem holds: only a
            // new situation (or its half-hourly reminder) is said and recorded
            if (result.status !== 'at_risk' || !result.isNew) return;

            const critical = result.expertAdvice.filter(a => a.priority === 'critical');
            for (const advice of critical.length > 0 ? critical : result.expertAdvice.slice(0, 1)) {
                this.voice.speak(advice.message, { priority: advice.priority });
            }

            const summary = result.expertAdvice.map(a => a.message).join(' ');
            this.memoryManager.addAlert({
                type: 'system_failure_risk',
                category: 'maintenance',
                message: summary,
                severity: critical.length > 0 ? 'alarm' : 'warn',
                issues: result.issues,
                warnings: result.warnings,
                timestamp: new Date().toISOString()
            });
            await this.logAnalysisToLogbook('maintenance', {
                summary,
                confidence: 0.9,
                issues: result.issues,
                warnings: result.warnings
            });

            // The LLM's explanation comes after, and the next checks do not wait
            // for it: it takes a minute on the Pi. Nobody needs it alongside
            if (this.isUnderway() && this.state.dnd === 'off') this._explainFailure(vesselData, result);
        } catch (error) {
            this._watchFailed('failures', error);
        }
    }

    /** Say what the LLM makes of a failure; one at a time, the first one wins */
    async _explainFailure(vesselData, result) {
        if (this._explaining) return;
        this._explaining = true;
        try {
            result.analysis = await this.failurePredictor.explain(vesselData, result);
            if (result.analysis?.speech && this.state.started) {
                this.voice.speak(result.analysis.speech, { priority: 'normal' });
            }
        } catch (error) {
            this.app.debug('Failure explanation error:', error.message);
        } finally {
            this._explaining = false;
        }
    }

    /**
     * Check AIS targets for collision risks.
     * Runs frequently (every 15s) to detect developing situations early.
     */
    async checkAIS() {
        if (!this.state.started) return;

        try {
            await this._checkTraffic();
            this._watchOk('ais');
        } catch (error) {
            this._watchFailed('ais', error);
        }
    }

    async _checkTraffic() {
        const vesselData = this.signalkProvider.getVesselData();
        this._checkDistressBeacons(this.aisAnalyzer.findDistressBeacons(vesselData));
        const { position, speedOverGround } = vesselData?.navigation || {};
        const noPosition = this._isSilent('navigation.position', !!position);
        const noSpeed = this._isSilent('navigation.speedOverGround', typeof speedOverGround === 'number');
        const blind = (noPosition || noSpeed) && this.modeManager.alertPolicy(this.state.mode).collision;
        this._reportSilence('ais.blind', blind);
        // The last position known would give the wrong vessels as dangerous
        if (blind) return;

        const result = this.aisAnalyzer.checkCollisionRisks(vesselData);

        this.state.aisTargetsInRange = result.totalInRange;
        this.state.lastAISCheck = {
            dangerCount: result.dangerCount,
            cautionCount: result.cautionCount,
            totalInRange: result.totalInRange,
            timestamp: new Date().toISOString()
        };

        // Alongside or at anchor, boats passing close by are normal: keep the
        // counts for the status, announce nothing.
        if (!this.modeManager.alertPolicy(this.state.mode).collision) {
            this.aisAnalyzer.resetAnnouncements();
            this.aisTraffic.reset();      // leaving port: no busy waters left over from before
            return;
        }

        const gate = this.aisTraffic.update(result, Date.now());
        this.aisAnalyzer.markAnnounced(gate.alerts);

        // Busy waters (a channel, a harbour approach): one grouped
        // announcement, repeated once, instead of an alarm per vessel
        if (gate.group) {
            const nearest = gate.group.nearest || {};
            const fmt = (v) => (Number.isFinite(v) ? v.toFixed(2) : '?');
            const message = this.cm.t(gate.group.repeat ? 'ais.busy_repeat' : 'ais.busy', {
                count: gate.group.count,
                name: nearest.name || this.cm.t('ais.unknown_vessel'),
                distance: fmt(nearest.range),
                cpa: fmt(nearest.cpa),
            });
            this.voice.speak(message, { priority: 'critical' });
            if (gate.group.started) {
                await this.logAnalysisToLogbook('safety', { summary: message, confidence: 0.9, aisTargets: gate.group.count });
            }
        }

        if (gate.alerts.length > 0) {
            // In racing mode, suppress non-critical AIS voice announcements
            // to avoid disrupting tactical focus. Danger-level alerts still announce.
            const isRacing = this.state.mode === 'racing';
            const hasDanger = gate.alerts.some(a => a.severity === 'alarm');
            const speech = gate.alerts.map(a => a.speech).join('. ');

            if (speech && (!isRacing || hasDanger)) {
                this.voice.speak(speech, { priority: 'critical' });
            }

            // No LLM here: its answer would come a minute later, about a
            // situation that has changed, and hold up the next checks. The
            // announcement above already carries the COLREGS advice.

            // Log collision risks to logbook — at most one entry per target
            // per cooldown window, and only the ones announced.
            for (const alert of gate.alerts) {
                if (alert.severity !== 'alarm') continue;
                const key = alert.mmsi || alert.target || 'unknown';
                const lastLogged = this._aisLogbookCooldown.get(key) || 0;
                if (Date.now() - lastLogged < this._aisLogbookCooldownMs) continue;
                this._aisLogbookCooldown.set(key, Date.now());

                await this.logAnalysisToLogbook('safety', {
                    summary: alert.message,
                    confidence: 0.95,
                    aisTarget: alert.target,
                    cpa: alert.cpa,
                    tcpa: alert.tcpa,
                    colregs: alert.colregs,
                    role: alert.role,
                    rule: alert.rule,
                    action: alert.action
                });
            }

            // Store in memory
            this.memoryManager.addAlert({
                type: 'ais_collision_risk',
                category: 'safety',
                message: gate.alerts.map(a => a.message).join(' '),
                severity: hasDanger ? 'alarm' : 'warn',
                targets: gate.alerts.map(a => a.target),
                dangerCount: result.dangerCount,
                timestamp: new Date().toISOString()
            });
        }

        // Periodic cleanup of AIS announcement cooldowns
        this.aisAnalyzer.cleanup();
    }

    /**
     * A distress beacon is an alarm of its own: whatever the range, the risk of
     * collision or the mode, at anchor and alongside included. Repeated every
     * two minutes, three times, and again if it comes back after a silence.
     * @param {Array} beacons  AISAnalyzer.findDistressBeacons()
     */
    _checkDistressBeacons(beacons) {
        const now = Date.now();
        const active = beacons.filter(b => !b.test);
        const pathOf = (mmsi) => `notifications.${this.config.pluginId || 'ocearo-core'}.distress.${mmsi.replace(/\D+/g, '') || 'beacon'}`;

        for (const [mmsi] of this._distress) {
            if (active.some(b => b.mmsi === mmsi)) continue;
            this.signalkProvider.writePath(pathOf(mmsi), null);
            this._distress.delete(mmsi);
        }

        for (const beacon of active) {
            const known = this._distress.get(beacon.mmsi);
            // Its position often comes after the first message: said at once then
            const located = beacon.range !== null;
            const newlyLocated = known && located && !known.located;
            if (known && !newlyLocated && (known.said >= DISTRESS_REPEATS || now - known.at < DISTRESS_REPEAT_MS)) continue;
            // Acknowledged on a display (Signal K Notifications API): no more reminders
            if (known && !newlyLocated && this.signalkProvider.isAnswered(pathOf(beacon.mmsi))) continue;

            const written = this.cm.t(located ? 'ais.alert.distress_beacon' : 'ais.alert.distress_beacon_no_position',
                { name: beacon.name, distance: beacon.range, bearing: beacon.bearing });
            this._distress.set(beacon.mmsi, { at: now, said: (known?.said || 0) + 1, located: located || !!known?.located });
            this.signalkProvider.writePath(pathOf(beacon.mmsi), {
                state: 'emergency', message: written, method: ['visual', 'sound'],
                timestamp: new Date(now).toISOString(),
                ...(beacon.position && { position: beacon.position })
            });
            this.voice.announce(textUtils.cleanForTTS(written, this.cm.language || 'en'), 'critical', { safety: true });
            if (!known) {
                this.logAnalysisToLogbook('safety', { summary: written, confidence: 0.95, aisTarget: beacon.name });
            }
        }
    }

    /**
     * Check for and process alerts
     */
    async checkAlerts() {
        if (!this.state.started) return;

        try {
            const notifications = this.signalkProvider.getNotifications();
            this.alertAnalyzer.noteEnded(notifications);
            const vesselData = await this.signalkProvider.getVesselData();
            const context = this._enrichedContext();

            this.state.alertsActive = notifications.filter(n =>
                n.state === 'alarm' || n.state === 'emergency'
            ).length;

            // Side by side: a minor alert the LLM is rewording must not hold
            // up an alarm, now or at the next check
            const errors = await Promise.all(notifications.map(n => this._processNotification(n, vesselData, context)));
            const error = errors.find(Boolean);
            if (error) throw error;
            this._watchOk('alerts');
        } catch (error) {
            this._watchFailed('alerts', error);
        }
    }

    /** @returns {Promise<Error|null>} what went wrong with this one */
    async _processNotification(notification, vesselData, context) {
        const { path } = notification;
        const urgent = notification.state === 'alarm' || notification.state === 'emergency';
        if (this._alertsInProgress.has(path) && !urgent) return null;
        this._alertsInProgress.add(path);
        try {
            const result = await this.alertAnalyzer.processAlert(notification, vesselData, context);
            if (!result) return null;

            if (result.shouldSpeak) {
                this.voice.announce(result.speech, VOICE_PRIORITY[result.severity] || 'normal', { safety: true });
            }

            // Critical alerts go to the logbook (processAlert has already
            // recorded every alert in the memory), not each of their reminders
            if (VOICE_PRIORITY[result.severity]) {
                const key = `alert:${path}:${result.severity}`;
                if (this._shouldSpeak(key, key, WEATHER_REPEAT_MS)) {
                    await this.logAnalysisToLogbook('alert', result);
                }
            }
            return null;
        } catch (error) {
            // An alarm that cannot be analysed is said as it came
            if (urgent && this.alertAnalyzer.speaksAlarms() && !this.signalkProvider.isAnswered(path)
                && this._shouldSpeak(`raw:${path}`, notification.state, WATCH_REPEAT_MS)) {
                const message = typeof notification.message === 'string' ? notification.message : path.replace(/^notifications\./, '');
                this.voice.announce(message, 'critical', { safety: true });
            }
            return error;
        } finally {
            this._alertsInProgress.delete(path);
        }
    }

    /**
     * Update weather analysis
     */
    async updateWeather() {
        if (!this.state.started) return;
        // Moored, the five-minute weather run buys nothing and keeps the SoC hot
        // (measured 83 degC with the firmware reporting frequency-capped). The
        // forecast is still fetched and displayed; only the LLM commentary stops.
        if (!this.isUnderway()) return;

        try {
            const vesselData = await this.signalkProvider.getVesselData();
            const context = this._enrichedContext();

            // Perform weather analysis
            const analysis = await this.meteoAnalyzer.analyzeConditions(
                vesselData,
                context
            );

            this.state.lastWeatherAnalysis = analysis;
            if (!analysis.assessment) return;

            // Check for significant changes
            if (this.shouldAnnounceWeather(analysis)) {
                this.voice.speak(analysis.analysis?.speech || analysis.speech);
            }

            // Record significant weather, once
            if (this.shouldLogWeatherAnalysis(analysis)) {
                this.memoryManager.addNavigationEntry({
                    type: 'weather_change',
                    data: analysis.assessment,
                    timestamp: new Date().toISOString()
                });
                await this.logAnalysisToLogbook('weather', analysis);
            }

        } catch (error) {
            // Handle LLM-related errors more gracefully
            if (error.message.includes('LLM service not available')) {
                this.app.debug('Weather analysis completed with basic functionality (LLM unavailable)');
            } else {
                this.app.debug('Weather update completed with fallback:', error.message);
            }
        }
    }

    /**
     * Perform periodic racing tactical advice.
     * Called by the racing timer when mode === 'racing'.
     */
    async performRacingAdvice() {
        if (!this.state.started || this.state.mode !== 'racing') return;
        if (this.state.dnd !== 'off') return;

        try {
            const vesselData = await this.signalkProvider.getVesselData();
            const courseData = this.signalkProvider.getCourseData();
            const result = await this.racingAnalyzer.analyze(vesselData, courseData);

            this.state.lastRacingAdvice = {
                ...result,
                timestamp: new Date().toISOString()
            };

            if (result.speechText) {
                this.voice.speak(result.speechText, { priority: 'high' });
            }

            await this.logAnalysisToLogbook('racing', {
                summary: result.speechText || 'Racing tactical advice',
                recommendations: result.expertAdvice?.map(a => a.message),
                metrics: {
                    bearing: result.bearing,
                    distanceNM: result.distanceNM,
                    vmgMark: result.vmgMark,
                    twaMark: result.twaMark,
                    efficiency: result.efficiency
                }
            });

            this.app.debug('Racing advice performed');
        } catch (error) {
            this.app.debug('Racing advice failed:', error.message);
        }
    }

    /**
     * Perform navigation point update (every 30 minutes)
     * Reports current position, speed, course, depth, and weather summary
     */
    async performNavigationPoint() {
        if (!this.state.started) return;
        if (this.state.dnd !== 'off') return;
        if (!this.modeManager.alertPolicy(this.state.mode).routine) return;
        
        try {
            const vesselData = await this.signalkProvider.getVesselData();
            
            const nav = vesselData.navigation || {};
            const env = vesselData.environment || {};
            
            const known = (value, format) => (finiteOrNull(value) === null ? null : format(value));
            const speed = known(nav.speedOverGround, v => (v * 1.94384).toFixed(1));
            const course = known(nav.courseOverGroundTrue, v => Math.round(v * 180 / Math.PI));
            const depth = known(env.depth?.belowKeel ?? env.depth?.belowTransducer, v => v.toFixed(1));

            // What is known is said, whatever is missing
            const message = [
                speed !== null && `SOG ${speed} ${this.cm.t('units.knots_abbr')}`,
                course !== null && `COG ${course}°`,
                depth !== null && `${depth}m`
            ].filter(Boolean).join(', ') || this.cm.t('general.no_data');
            
            // Speak the navigation point if configured
            if (this.config.schedules?.speakNavPoint !== false) {
                this.voice.speak(message, { priority: 'low' });
            }
            
            // Add to navigation history
            this.memoryManager.addNavigationEntry({
                type: 'nav_point',
                data: {
                    speed: speed ? parseFloat(speed) : null,
                    course,
                    depth: depth ? parseFloat(depth) : null,
                    position: nav.position
                },
                timestamp: new Date().toISOString()
            });
            
            this.app.debug('Navigation point recorded');
            
        } catch (error) {
            this.app.debug('Navigation point failed:', error.message);
        }
    }

    /**
     * Create hourly logbook entry
     * Automatically records vessel state to the logbook every hour, also in
     * do-not-disturb: the logbook makes no noise
     */
    async createHourlyLogbookEntry() {
        if (!this.state.started) return;
        
        try {
            const vesselData = await this.signalkProvider.getVesselData();

            // Extract data for logbook entry
            const nav = vesselData.navigation || {};
            const env = vesselData.environment || {};

            const position = nav.position;
            const sogKts = nav.speedOverGround !== undefined && nav.speedOverGround !== null
                ? nav.speedOverGround * 1.94384
                : null;

            // At the dock/anchor nothing changes hour after hour: write ONE
            // stationary entry, then stay quiet until the boat moves again.
            const stationary = sogKts !== null && sogKts < 0.5;
            if (stationary && this._lastHourlyStationary) {
                this.app.debug('Hourly logbook entry skipped (still stationary)');
                return;
            }
            this._lastHourlyStationary = stationary;

            const speed = sogKts !== null ? sogKts.toFixed(1) : null;
            const course = nav.courseOverGroundTrue !== undefined && nav.courseOverGroundTrue !== null
                ? Math.round(nav.courseOverGroundTrue * 180 / Math.PI)
                : null;
            const heading = nav.headingTrue !== undefined && nav.headingTrue !== null
                ? Math.round(nav.headingTrue * 180 / Math.PI)
                : null;
            const depth = env.depth?.belowKeel !== undefined && env.depth?.belowKeel !== null
                ? env.depth.belowKeel.toFixed(1)
                : null;
            // True wind, measured or worked out from the apparent wind
            const windSpeed = Number.isFinite(vesselData.wind?.speed) ? vesselData.wind.speed.toFixed(1) : null;
            const windAngle = env.wind?.angleApparent !== undefined && env.wind?.angleApparent !== null
                ? Math.round(env.wind.angleApparent * 180 / Math.PI)
                : null;

            // Build summary from the data that actually exists — no N/A filler
            const ktsLabel = this.cm.t('units.knots_abbr');
            const parts = [];
            if (position?.latitude !== undefined) {
                parts.push(`${position.latitude.toFixed(4)}°, ${position.longitude.toFixed(4)}°`);
            }
            if (speed !== null) parts.push(`SOG ${speed} ${ktsLabel}`);
            if (course !== null) parts.push(`COG ${course}°`);
            if (windSpeed !== null) parts.push(`${this.cm.t('logbook.wind')} ${windSpeed} ${ktsLabel}`);
            if (depth !== null) parts.push(`${depth} m`);
            const summary = parts.length > 0 ? parts.join(', ') : this.cm.t('general.no_data');

            // Create logbook entry
            const logEntry = {
                summary,
                confidence: 1.0,
                metrics: {
                    speed: speed !== null ? parseFloat(speed) : null,
                    course,
                    heading,
                    depth: depth ? parseFloat(depth) : null,
                    windSpeed: windSpeed ? parseFloat(windSpeed) : null,
                    windAngle
                },
                position,
                automatic: true,
                entryType: 'hourly'
            };
            
            // Log to logbook
            await this.logbookManager.logAnalysis('hourly_entry', logEntry);
            
            // Optionally speak confirmation
            if (this.config.schedules?.speakHourlyLog) {
                this.voice.speak(this.cm.t('logbook.memory_note', { note: 'hourly' }), { priority: 'low' });
            }
            
            this.app.debug('Hourly logbook entry created');
            
        } catch (error) {
            this.app.debug('Hourly logbook entry failed:', error.message);
        }
    }

    /** A dangerous heel or storm conditions, said at once */
    async _sayUrgentSail() {
        if (!this.state.started || this.modeManager.isStationary(this.state.mode) || !this.isUnderway()) return;
        if (this.state.dnd === 'all') return;
        try {
            const vesselData = await this.signalkProvider.getVesselData();
            const urgent = this.sailSettingsAnalyzer.urgentMessage(vesselData, {
                speed: vesselData.wind?.speed ?? 0,
                direction: vesselData.wind?.direction,
                gustSpeed: vesselData.wind?.gust
            });
            if (urgent && this._shouldSpeak('sail.urgent', urgent)) {
                this.voice.speak(urgent, { priority: 'critical' });
            }
        } catch (error) {
            this.app.error(`Heel and storm check failed: ${error.message}`);
        }
    }

    /**
     * Analyze sailing performance and course
     */
    async analyzeSailing() {
        if (!this.state.started || this.modeManager.isStationary(this.state.mode)) return;
        // Sail trim advice is meaningless alongside, and the LLM run behind it is
        // the heaviest recurring job on the Pi.
        if (!this.isUnderway()) return;
        if (this.state.dnd === 'all') return;
        
        try {
            const vesselData = await this.signalkProvider.getVesselData();
            const context = this._enrichedContext();
            // Make tide available to sail advice (cached, cheap) so trim/route advice
            // can account for set, coefficient and depth-at-tide.
            if (this.tidesProvider) {
                try {
                    const tide = await this.tidesProvider.getTideData();
                    if (tide?.current) context.tide = tide.current;
                } catch { /* tide optional */ }
            }
            let courseAnalysis = null;

            // Get wind data
            // No wind direction: leave it undefined so the analysers say so,
            // rather than advising on a made-up northerly
            const windData = {
                speed: vesselData.wind?.speed ?? 0,
                direction: vesselData.wind?.direction,
                gustSpeed: vesselData.wind?.gust
            };
            
            if (this.state.dnd !== 'off') return;

            // Course analysis if destination set
            // Tactical course options need the wind's direction, our heading and position
            const destination = this._destination(context);
            const position = normaliseDestination(vesselData.position);
            if (destination && position && Number.isFinite(windData.direction) && Number.isFinite(vesselData.heading)) {
                const targetBearing = this.calculateBearing(position, destination);
                
                courseAnalysis = await this.sailCourseAnalyzer.analyzeCourse(
                    vesselData,
                    targetBearing,
                    windData,
                    context
                );
                
                // Announce course changes if recommended (de-duplicated)
                if (courseAnalysis.recommended.changeWorthwhile) {
                    const message = courseAnalysis.analysis?.speech || courseAnalysis.analysis ||
                        courseAnalysis.recommended.recommendation.message;
                    if (this._shouldSpeak('sail.course', message)) {
                        this.voice.speak(message);
                        // Log significant course recommendations only when actually announced
                        await this.logAnalysisToLogbook('navigation', courseAnalysis);
                    }
                }
            }
            
            // Sail settings analysis
            const settingsAnalysis = await this.sailSettingsAnalyzer.analyzeSailSettings(
                vesselData,
                windData,
                context
            );
            
            // Announce important adjustments
            const important = settingsAnalysis.adjustments.filter(
                adj => adj.priority === 'high' || adj.priority === 'critical'
            );
            
            if (important.length > 0) {
                const settingsMessage = settingsAnalysis.analysis?.speech || settingsAnalysis.analysis ||
                    this.sailSettingsAnalyzer.getFallbackMessage(settingsAnalysis.conditions, important);
                if (this._shouldSpeak('sail.settings', settingsMessage)) {
                    this.voice.speak(settingsMessage);
                    // Log sail setting recommendations only when actually announced
                    await this.logAnalysisToLogbook('performance', settingsAnalysis);
                }
            }
            
            this.state.lastSailAnalysis = {
                course: courseAnalysis,
                settings: settingsAnalysis,
                timestamp: new Date().toISOString()
            };
            
        } catch (error) {
            this.app.error(`Sail analysis failed: ${error.message}`);
        }
    }

    /**
     * Handle manual analysis request
     */
    async requestAnalysis(type) {
        try {
            const vesselData = await this.signalkProvider.getVesselData();
            const context = this._enrichedContext();

            switch (type) {
                case 'weather': {
                    const weatherAnalysis = await this.meteoAnalyzer.analyzeConditions(
                        vesselData,
                        context
                    );
                    this.voice.speak(weatherAnalysis.analysis?.speech || weatherAnalysis.speech, { priority: 'high' });
                    
                    // Always log manual weather requests
                    await this.logAnalysisToLogbook('weather', {
                        ...weatherAnalysis,
                        manual: true,
                        requestType: 'manual_weather_analysis'
                    });
                    
                    return weatherAnalysis;
                }
                case 'sail': {
                    // Alongside nothing is analysed: an old result would pass
                    // for the current one
                    const before = this.state.lastSailAnalysis;
                    await this.analyzeSailing();
                    
                    const sailResult = this.state.lastSailAnalysis === before ? null : this.state.lastSailAnalysis;

                    // Log manual sail analysis
                    if (sailResult) {
                        await this.logAnalysisToLogbook('navigation', {
                            ...sailResult,
                            manual: true,
                            requestType: 'manual_sail_analysis'
                        });
                    }

                    if (!sailResult) {
                        const fallback = {
                            analysis: this.cm.t('general.analysis_failed'),
                            speech: this.cm.t('general.analysis_failed'),
                            timestamp: new Date().toISOString(),
                            settings: { adjustments: [] },
                            course: null
                        };
                        this.voice.speak(fallback.speech, { priority: 'normal' });
                        return fallback;
                    }

                    // Speak the sail analysis result
                    const sailSpeech = sailResult.settings?.analysis?.speech || sailResult.course?.analysis?.speech;
                    if (sailSpeech) {
                        this.voice.speak(sailSpeech, { priority: 'high' });
                    }

                    return sailResult;
                }
                case 'alerts': {
                    const alerts = this.memoryManager.getRecentAlerts(60);
                    const summary = this.alertAnalyzer.getAlertSummary(alerts);
                    this.voice.speak(summary, { priority: 'high' });
                    
                    // Log alert summary request
                    await this.logAnalysisToLogbook('safety', {
                        summary: summary,
                        alertCount: alerts.length,
                        manual: true,
                        requestType: 'manual_alert_summary'
                    });
                    
                    return { alerts, summary };
                }
                case 'racing': {
                    const vesselDataRacing = await this.signalkProvider.getVesselData();
                    const courseData = this.signalkProvider.getCourseData();
                    const racingResult = await this.racingAnalyzer.analyze(vesselDataRacing, courseData);

                    if (racingResult.speechText) {
                        this.voice.speak(racingResult.speechText, { priority: 'high' });
                    }

                    await this.logAnalysisToLogbook('racing', {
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
                case 'route': {
                    const position = normaliseDestination(vesselData.position);
                    const weatherData = position && this.weatherProvider
                        ? await this.weatherProvider.getWeatherData(position).catch(() => null)
                        : null;
                    const routeAnalysis = await this.routePlanner.planRoute(vesselData, weatherData, {
                        ...context,
                        destination: this._destination(context)
                    });
                    
                    if (routeAnalysis.status === 'planned') {
                        const message = routeAnalysis.analysis?.speech || this.cm.t('route.planned', {
                            distance: routeAnalysis.distanceNM,
                            bearing: routeAnalysis.bearing,
                            hours: routeAnalysis.etaHours
                        });
                        this.voice.speak(message, { priority: 'high' });
                        
                        await this.logAnalysisToLogbook('navigation', {
                            summary: 'Route planned',
                            distanceNM: routeAnalysis.distanceNM,
                            etaHours: routeAnalysis.etaHours,
                            manual: true,
                            requestType: 'manual_route_analysis'
                        });
                    } else {
                        this.voice.speak(routeAnalysis.message, { priority: 'normal' });
                    }
                    
                    return routeAnalysis;
                }
                case 'ais': {
                    // On request: the full picture, whatever the watch already announced
                    // (and without touching its announcement cooldowns)
                    const vesselDataAIS = this.signalkProvider.getVesselData();
                    const targets = this.aisAnalyzer.analyzeTargets(vesselDataAIS);
                    const risky = targets.filter(x => x.risk === 'danger' || x.risk === 'caution');
                    const aisResult = {
                        targets,
                        totalInRange: targets.length,
                        dangerCount: targets.filter(x => x.risk === 'danger').length,
                        cautionCount: targets.filter(x => x.risk === 'caution').length,
                    };
                    let aisSpeech;
                    if (aisResult.totalInRange === 0) {
                        aisSpeech = this.cm.t('ais.no_targets');
                    } else {
                        aisSpeech = this.cm.t('ais.summary', {
                            total: aisResult.totalInRange,
                            danger: aisResult.dangerCount,
                            caution: aisResult.cautionCount
                        });
                        const details = risky.slice(0, 2).map(x => this.aisAnalyzer._buildAlertMessage(x));
                        if (details.length) aisSpeech += ' ' + details.join(' ');
                    }
                    this.voice.speak(aisSpeech, { priority: 'high' });
                    return { ...aisResult, speech: aisSpeech };
                }
                case 'status': {
                    const status = this.getSystemStatus();
                    const statusMessage = this.formatStatusMessage(status);
                    this.voice.speak(statusMessage, { priority: 'high' });
                    
                    // Log system status request
                    await this.logAnalysisToLogbook('maintenance', {
                        summary: statusMessage,
                        systemStatus: status,
                        manual: true,
                        requestType: 'manual_status_check'
                    });
                    
                    return status;
                }
                case 'logbook': {
                    // Get recent logbook entries for analysis
                    const entries = await this.logbookManager.getAnalysisEntries();
                    
                    // Perform comprehensive logbook analysis
                    const logbookAnalysis = await this.analyzeLogbookEntries(entries, vesselData, context);
                    
                    // Speak the summary
                    if (logbookAnalysis.speech) {
                        this.voice.speak(logbookAnalysis.speech, { priority: 'high' });
                    }
                    
                    // Log the logbook analysis
                    await this.logAnalysisToLogbook('logbook_review', {
                        ...logbookAnalysis,
                        manual: true,
                        requestType: 'manual_logbook_analysis',
                        entriesAnalyzed: entries.length
                    });
                    
                    return logbookAnalysis;
                }
                case 'briefing': {
                    // Holistic situation report synthesising weather, tide, route and AIS.
                    const briefing = await this.generateSituationBriefing();
                    if (briefing?.speech) {
                        this.voice.speak(briefing.speech, { priority: 'high' });
                    }
                    await this.logAnalysisToLogbook('briefing', {
                        summary: briefing?.text || briefing?.speech || '',
                        manual: true,
                        requestType: 'manual_situation_briefing'
                    });
                    return briefing || { speech: '', text: '' };
                }
                default:
                    throw new Error(`Unknown analysis type: ${type}`);
            }
        } catch (error) {
            if (error.message.includes('LLM service not available')) {
                this.app.debug(`Manual analysis ${type} skipped - LLM service not available`);
                this.voice.speak(this.cm.t('general.ai_unavailable'), { priority: 'high' });
                throw new Error('AI service unavailable', { cause: error });
            } else {
                this.app.debug(`Manual analysis ${type} failed:`, error.message);
                this.voice.speak(this.cm.t('general.analysis_failed'));
                throw error;
            }
        }
    }

    /**
     * The crew chose "anchored": the anchor is where the boat is now, whatever
     * the automatic mode setting. Without a position, checkModeTransition arms
     * the alarm as soon as one comes.
     */
    _armAnchor() {
        if (this.anchorPlugin.anchorState.isMonitoring()) return;
        const waiting = this._anchorToArm;
        this._anchorToArm = !this.anchorPlugin.dropHere();
        if (this._anchorToArm && !waiting) {
            this.voice.announce(this.cm.t('anchor.notArmed'), 'high', { safety: true });
        }
    }

    /**
     * Update operating mode.
     * Notifies the anchor plugin so it can manage alarm lifecycle and
     * emit mode-change warnings if the anchor is still deployed.
     *
     * @param {string} mode
     * @param {object} [options]
     * @param {'user'|'auto'} [options.source='user']  'auto' for a departure
     *   detected by the ModeManager. A user choosing 'anchored' drops the anchor
     *   here (arming the drag alarm); a user leaving 'anchored' raises it.
     */
    updateMode(mode, { source = 'user' } = {}) {
        const validModes = ['sailing', 'anchored', 'motoring', 'moored', 'racing'];

        if (!validModes.includes(mode)) {
            throw new Error(`Invalid mode: ${mode}. Valid modes are: ${validModes.join(', ')}`);
        }
        
        const previousMode = this.state.mode;
        if (mode === previousMode) {
            // The UI re-sends its mode; only remember that the crew chose it
            this.state.modeSource = source;
            this.modeManager.setMode(mode, source);
            // Already "anchored", but with no anchor down: the crew means here
            if (source === 'user' && mode === 'anchored') this._armAnchor();
            return;
        }
        this._anchorToArm = false;

        if (source === 'user') {
            if (mode === 'anchored') {
                this._armAnchor();
            } else if (previousMode === 'anchored' && this.anchorPlugin.anchorState.isMonitoring()) {
                this.anchorPlugin.raiseHere();
            }
        }

        this.state.mode = mode;
        this.state.modeSource = source;
        this.modeManager.setMode(mode, source);
        // Alongside, or leaving an anchorage: a pending depth alert is stale
        if (mode === 'moored' || previousMode === 'anchored') {
            this._clearDepthNotification();
        }

        // Delegate anchor lifecycle to AnchorPlugin
        try {
            this.anchorPlugin.handleModeChange(mode);
        } catch (error) {
            this.app.debug('Error in anchor mode change handler:', error.message);
        }
        
        // Adjust schedules based on mode
        if (mode === 'anchored' || mode === 'moored') {
            // Stop sail analysis and racing timer
            if (this.timers.sailAnalysis) {
                clearInterval(this.timers.sailAnalysis);
                delete this.timers.sailAnalysis;
            }
            this._stopRacingTimer();
        } else if (mode === 'racing') {
            // Ensure sail analysis runs and start racing timer
            if (!this.timers.sailAnalysis) {
                this.timers.sailAnalysis = setInterval(() => {
                    this.analyzeSailing();
                }, this.schedules.sailAnalysis);
            }
            this._startRacingTimer();
        } else {
            // Normal sailing/motoring: stop racing timer, ensure sail analysis runs
            this._stopRacingTimer();
            if (!this.timers.sailAnalysis) {
                this.timers.sailAnalysis = setInterval(() => {
                    this.analyzeSailing();
                }, this.schedules.sailAnalysis);
            }
        }
        
        // Log mode change (the logbook puts the "Mode:" label in front itself)
        this.logSystemEvent('mode_change', {
            summary: `${this.cm.t(`mode.${previousMode}`)} → ${this.cm.t(`mode.${mode}`)}`,
            previousMode,
            newMode: mode,
            confidence: 1.0
        });
        
        const localizedMode = this.cm.t(`mode.${mode}`);
        this.voice.speak(this.cm.t(source === 'auto' ? 'mode.departure' : 'mode.changed', { mode: localizedMode }));
    }

    /**
     * Log analysis results to SignalK-Logbook
     */
    async logAnalysisToLogbook(analysisType, result) {
        try {
            // Prepare analysis data for logbook
            const analysisData = {
                summary: result.analysis?.text || result.text || result.analysis?.speech || result.speech || result.summary || 'Analysis completed',
                confidence: result.confidence || this.calculateConfidence(result),
                recommendations: this.extractRecommendations(result),
                metrics: this.extractMetrics(result),
                timestamp: new Date().toISOString()
            };

            // Add analysis-specific metadata
            if (result.assessment) {
                analysisData.assessment = result.assessment;
            }
            if (result.recommended) {
                analysisData.recommended = result.recommended;
            }
            if (result.adjustments) {
                analysisData.adjustments = result.adjustments;
            }
            if (result.manual) {
                analysisData.manual = true;
                analysisData.requestType = result.requestType;
            }

            await this.logbookManager.logAnalysis(analysisType, analysisData);
            this.app.debug(`Analysis logged to logbook: ${analysisType}`);
            
        } catch (error) {
            this.app.debug('Failed to log analysis to logbook:', error.message);
        }
    }

    /**
     * Log system events to logbook
     */
    async logSystemEvent(eventType, data) {
        // Bare startup/shutdown markers add one entry per SignalK restart and
        // drown the logbook (the startup analysis already records a real
        // briefing). Only log them when explicitly enabled; mode changes and
        // other events remain part of the cruise chronology.
        if ((eventType === 'startup' || eventType === 'shutdown') &&
            this.config.logbook?.logSystemEvents !== true) {
            this.app.debug(`System event ${eventType} not logged (logbook.logSystemEvents disabled)`);
            return;
        }

        try {
            await this.logbookManager.logAnalysis(eventType, {
                summary: data.summary,
                confidence: data.confidence || 1.0,
                systemEvent: true,
                ...data
            });
        } catch (error) {
            this.app.debug('Failed to log system event to logbook:', error.message);
        }
    }

    /**
     * Extract recommendations from analysis result
     */
    extractRecommendations(result) {
        const recommendations = [];
        
        if (result.recommended?.recommendation?.message) {
            recommendations.push(result.recommended.recommendation.message);
        }
        
        if (result.adjustments) {
            recommendations.push(...result.adjustments
                .filter(adj => adj.priority === 'high' || adj.priority === 'critical')
                .map(adj => adj.action)
            );
        }
        
        if (result.assessment?.alerts) {
            recommendations.push(...result.assessment.alerts
                .map(alert => alert.recommendation)
                .filter(Boolean)
            );
        }
        
        return recommendations.length > 0 ? recommendations : undefined;
    }

    /**
     * Extract metrics from analysis result
     */
    extractMetrics(result) {
        const metrics = {};
        
        if (result.assessment) {
            if (result.assessment.windStrength) {
                metrics.windStrength = result.assessment.windStrength;
            }
            if (result.assessment.seaState) {
                metrics.seaState = result.assessment.seaState;
            }
            if (result.assessment.visibility) {
                metrics.visibility = result.assessment.visibility;
            }
        }
        
        if (result.recommended?.efficiency) {
            metrics.efficiency = result.recommended.efficiency;
        }
        
        if (result.performance) {
            Object.assign(metrics, result.performance);
        }
        
        return Object.keys(metrics).length > 0 ? metrics : undefined;
    }

    /**
     * Calculate confidence score for analysis
     */
    calculateConfidence(result) {
        let confidence = 0.5; // Base confidence
        
        // Higher confidence for analyses with multiple data points
        if (result.assessment) confidence += 0.2;
        if (result.recommended) confidence += 0.2;
        if (result.adjustments && result.adjustments.length > 0) confidence += 0.1;
        
        // Lower confidence if LLM service issues
        if (!this.llm.isConnected()) confidence -= 0.3;
        
        return Math.max(0.1, Math.min(1.0, confidence));
    }

    /**
     * Check if weather analysis should be logged
     */
    shouldLogWeatherAnalysis(analysis, now = Date.now()) {
        const { alerts = [], trend, windStrength } = analysis.assessment;
        const deteriorating = trend?.overall === 'deteriorating';
        const signature = [
            windStrength,
            deteriorating ? 'deteriorating' : 'steady',
            ...alerts.map(alert => alert.type).sort()
        ].join('|');
        const last = this._loggedWeather;

        const eventful = alerts.length > 0 || deteriorating;
        const changed = last.signature === null ? eventful : signature !== last.signature;
        // More alerts than last time go in at once; the rest waits its turn, so
        // a wind on the edge between two strengths does not fill the logbook
        const worse = alerts.length > (last.alerts || 0);
        if (!changed || !(worse || now - last.at >= WEATHER_REPEAT_MS)) return false;

        this._loggedWeather = { signature, alerts: alerts.length, at: now };
        return true;
    }


    /**
     * Is this weather worth interrupting the crew for? The first analysis is,
     * then only what got worse since the last announcement, at most every half
     * hour. Weather that improves becomes the new reference in silence.
     */
    shouldAnnounceWeather(analysis, now = Date.now()) {
        const current = analysis.assessment;
        const { assessment: told, at } = this._announcedWeather;
        if (told && !this._weatherWorsened(told, current)) {
            this._announcedWeather = { assessment: current, at };
            return false;
        }
        if (told && now - at < WEATHER_REPEAT_MS) return false;
        this._announcedWeather = { assessment: current, at: now };
        return true;
    }

    _weatherWorsened(before, now) {
        const force = now.beaufort?.force ?? 0;
        return (force >= 4 && force > (before.beaufort?.force ?? 0)) ||
            (now.alerts?.length || 0) > (before.alerts?.length || 0) ||
            (now.trend?.overall === 'deteriorating' && before.trend?.overall !== 'deteriorating') ||
            (now.pressure?.trend === 'falling_fast' && before.pressure?.trend !== 'falling_fast') ||
            (now.squallRisk === 'high' && before.squallRisk !== 'high') ||
            (!!now.windAgainstTide?.danger && !before.windAgainstTide?.danger);
    }

    /**
     * Where the boat is going: the destination given to the plugin, else the
     * active waypoint of the server's course.
     * @returns {{name: string|null, latitude: number, longitude: number}|null}
     */
    _destination(context) {
        const given = normaliseDestination(context?.destination);
        if (given) return given;
        try {
            const course = this.signalkProvider.getCourseData?.();
            return normaliseDestination(course?.nextPoint) || normaliseDestination(course);
        } catch {
            return null;
        }
    }

    /**
     * Is the vessel under way?
     *
     * Reads `navigation.state` (autostate plugin). Unknown state means under way,
     * so a missing plugin can never silently disable an analysis.
     * @returns {boolean}
     */
    isUnderway() {
        if (this.modeManager.isStationary(this.state.mode)) return false;
        try {
            const state = this.signalkProvider?._getSelfPath?.('navigation.state');
            if (typeof state !== 'string') return true;
            return !['moored', 'anchored'].includes(state);
        } catch {
            return true;
        }
    }

    /**
     * Gate a spoken recommendation to avoid repeating the same advice every cycle.
     * Returns true (and records it) only if the message changed for this key, or the
     * repeat window elapsed since it was last spoken.
     * @param {string} key       logical channel, e.g. 'sail.course'
     * @param {string} message   the message about to be spoken
     * @param {number} [repeatMs] repeat window
     * @returns {boolean}
     */
    _shouldSpeak(key, message, repeatMs = this._announceRepeatMs) {
        const signature = String(message || '').toLowerCase().replace(/\s+/g, ' ').trim();
        if (!signature) return false;

        const now = Date.now();
        const last = this._spokenLog.get(key);
        if (last && last.signature === signature && (now - last.ts) < repeatMs) {
            return false;
        }
        this._spokenLog.set(key, { signature, ts: now });
        return true;
    }

    /**
     * Calculate bearing between two positions
     */
    calculateBearing(from, to) {
        const dLon = (to.longitude - from.longitude) * Math.PI / 180;
        const lat1 = from.latitude * Math.PI / 180;
        const lat2 = to.latitude * Math.PI / 180;
        
        const y = Math.sin(dLon) * Math.cos(lat2);
        const x = Math.cos(lat1) * Math.sin(lat2) -
                 Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
        
        const bearing = Math.atan2(y, x) * 180 / Math.PI;
        return (bearing + 360) % 360;
    }

    /**
     * Set do-not-disturb mode ('off' | 'safety' | 'all').
     * While active, scheduled LLM analyses are skipped and voice output is
     * filtered: 'safety' keeps only safety/critical announcements (depth,
     * SignalK alarms, AIS collision), 'all' silences everything.
     * @param {string} mode
     * @param {number} [durationMinutes] auto-revert to 'off' after this delay
     */
    setDnd(mode, durationMinutes) {
        const validModes = ['off', 'safety', 'all'];
        if (!validModes.includes(mode)) {
            throw new Error(`Invalid DND mode: ${mode}`);
        }

        this.state.dnd = mode;
        this.state.dndUntil = null;
        this.voice.setDnd(mode);

        if (this.dndTimer) {
            clearTimeout(this.dndTimer);
            this.dndTimer = null;
        }
        if (mode !== 'off' && durationMinutes > 0) {
            this.state.dndUntil = new Date(Date.now() + durationMinutes * 60000).toISOString();
            this.dndTimer = setTimeout(() => this.setDnd('off'), durationMinutes * 60000);
        }

        this.app.debug(`DND mode set to ${mode}${this.state.dndUntil ? ` until ${this.state.dndUntil}` : ''}`);
        return this.getDndStatus();
    }

    getDndStatus() {
        return { mode: this.state.dnd, until: this.state.dndUntil };
    }

    /**
     * Get system status including AIS, pressure and anchor data.
     */
    getSystemStatus() {
        const weatherAssessment = this.state.lastWeatherAnalysis?.assessment;
        return {
            mode: this.state.mode,
            modeSource: this.state.modeSource,
            autoMode: this.autoMode,
            started: this.state.started,
            dnd: this.getDndStatus(),
            alertsActive: this.state.alertsActive,
            lastWeatherUpdate: this.state.lastWeatherAnalysis?.timestamp,
            lastSailAnalysis: this.state.lastSailAnalysis?.timestamp,
            llmConnected: this.llm.isConnected(),
            voiceEnabled: this.voice.enabled,
            memorySize: this.memoryManager.getStatistics(),
            logbookConnected: this.logbookManager.isConnected,
            logbookBackend: this.logbookManager.backend,
            ais: this.state.lastAISCheck || { totalInRange: 0 },
            anchor: {
                state: this.anchorPlugin.getState(),
                currentRadius: this.anchorPlugin.getCurrentRadius(),
                dragging: this.anchorPlugin.anchorAlarm.isDragging()
            },
            weather: weatherAssessment ? {
                beaufort: weatherAssessment.beaufort?.force,
                windStrength: weatherAssessment.windStrength,
                seaState: weatherAssessment.seaState,
                pressure: weatherAssessment.pressure,
                squallRisk: weatherAssessment.squallRisk,
                trend: weatherAssessment.trend?.overall
            } : null
        };
    }

    /**
     * Format status message for speech, including AIS and weather.
     */
    formatStatusMessage(status) {
        const parts = [];
        
        const activeLabel = status.started ? this.cm.t('status.active') : this.cm.t('status.inactive');
        parts.push(`${this.cm.t('status.system')}: ${activeLabel}`);
        parts.push(`${this.cm.t('status.mode_label')}: ${this.cm.t(`mode.${status.mode}`)}`);
        
        if (status.alertsActive > 0) {
            parts.push(this.cm.t('status.alerts_count', { count: status.alertsActive }));
        }
        
        if (status.weather) {
            const bf = status.weather.beaufort;
            const trend = status.weather.trend;
            if (bf !== undefined) {
                const seaState = this.cm.t(`weather.sea_state.${status.weather.seaState}`) || status.weather.seaState;
                const trendStr = this.cm.t(`weather.trend.${trend}`) || trend || 'stable';
                parts.push(this.cm.t('status.weather_summary', { beaufort: bf, seaState, trend: trendStr }));
            }
            if (status.weather.squallRisk === 'high') {
                parts.push(this.cm.t('status.squall_risk_high'));
            }
        }
        
        if (status.ais && status.ais.totalInRange > 0) {
            parts.push(this.cm.t('status.ais_summary', {
                total: status.ais.totalInRange,
                danger: status.ais.dangerCount || 0
            }));
        }
        
        if (!status.llmConnected) {
            parts.push(this.cm.t('status.ai_offline'));
        }
        if (!status.logbookConnected) {
            parts.push(this.cm.t('status.logbook_offline'));
        }
        
        return parts.join('. ');
    }

    /**
     * Get tank levels from SignalK
     */
    async getTankLevels() {
        try {
            const tanks = {};
            
            // Common tank types to check
            const tankTypes = ['fuel', 'freshWater', 'wasteWater', 'blackWater', 'liveWell', 'ballast'];
            
            for (const tankType of tankTypes) {
                try {
                    const tankData = this.signalkProvider._getSelfBranch(`tanks.${tankType}`);
                    if (tankData && typeof tankData === 'object') {
                        for (const [tankId, data] of Object.entries(tankData)) {
                            if (Number.isFinite(data?.currentLevel)) {
                                const level = Math.round(data.currentLevel * 100);
                                const margin = WASTE_TANKS.includes(tankType) ? 100 - level : level;
                                const capacity = data.capacity || null;
                                tanks[`${tankType}_${tankId}`] = {
                                    type: tankType,
                                    level: level,
                                    margin,
                                    capacity: capacity,
                                    status: margin < 20 ? 'low' : margin < 50 ? 'medium' : 'good'
                                };
                            }
                        }
                    }
                } catch (error) {
                    // Tank type not available, continue
                }
            }
            
            return tanks;
        } catch (error) {
            this.app.debug('Failed to get tank levels:', error.message);
            return {};
        }
    }

    /**
     * Get battery levels from SignalK
     */
    async getBatteryLevels() {
        try {
            const batteries = {};
            
            // Get electrical data using the vessel data method
            const vesselData = await this.signalkProvider.getVesselData();
            const electrical = vesselData.electrical;
            
            if (electrical && electrical.batteries) {
                for (const [batteryId, batteryData] of Object.entries(electrical.batteries)) {
                    if (batteryData) {
                        // Plain values from the provider (older shapes kept { value })
                        const v = (x) => (x && typeof x === 'object' && 'value' in x ? x.value : x);
                        const voltage = v(batteryData.voltage);
                        const current = v(batteryData.current);
                        const capacity = v(batteryData.capacity?.stateOfCharge);
                        
                        const known = (x, factor, scale) => (Number.isFinite(x) ? Math.round(x * factor) / scale : null);
                        if (Number.isFinite(voltage) || Number.isFinite(capacity)) {
                            batteries[batteryId] = {
                                voltage: known(voltage, 10, 10),
                                current: known(current, 10, 10),
                                capacity: known(capacity, 100, 1),
                                status: this.getBatteryStatus(voltage, capacity)
                            };
                        }
                    }
                }
            }
            
            return batteries;
        } catch (error) {
            this.app.debug('Failed to get battery levels:', error.message);
            return {};
        }
    }

    /**
     * Determine battery status based on voltage and capacity
     */
    getBatteryStatus(voltage, capacity) {
        if (Number.isFinite(capacity)) {
            if (capacity < 0.2) return 'critical';
            if (capacity < 0.5) return 'low';
            if (capacity < 0.8) return 'medium';
            return 'good';
        }
        
        if (Number.isFinite(voltage)) {
            // Rough estimation for 12V system
            if (voltage < 11.8) return 'critical';
            if (voltage < 12.2) return 'low';
            if (voltage < 12.6) return 'medium';
            return 'good';
        }
        
        return 'unknown';
    }

    /**
     * Generate comprehensive startup report
     */
    generateStartupReport(analysisResults, config) {
        const parts = [];
        const summary = [];
        
        if (analysisResults.weather && config.includeWeatherForecast !== false) {
            const weather = analysisResults.weather;
            if (weather.speech) {
                parts.push(typeof weather.speech === 'string' ? weather.speech : String(weather.speech || ''));
                const strength = weather.assessment?.windStrength;
                const strengthText = strength ? this.cm.t(`weather.strength.${strength}`) : null;
                summary.push(`${this.cm.t('reports.weather')}: ${strengthText && strengthText !== `weather.strength.${strength}` ? strengthText.toLowerCase() : (strength || 'ok')}`);
            }
        }
        
        if (analysisResults.tides && config.includeTides !== false) {
            const tides = analysisResults.tides;
            if (tides.next?.high || tides.next?.low) {
                const nextTide = tides.next.high && tides.next.low ? 
                    (tides.next.high.time < tides.next.low.time ? tides.next.high : tides.next.low) :
                    (tides.next.high || tides.next.low);
                
                const dateLocale = this.cm.t('meta.dateLocale') || 'en-US';
                const timeStr = nextTide.time.toLocaleTimeString(dateLocale, { hour: '2-digit', minute: '2-digit' });
                const heightStr = `${nextTide.height.toFixed(1)}m`;
                const typeStr = this.cm.t(`tides.${nextTide.type.toLowerCase()}`);

                parts.push(this.cm.t('tides.next', { type: typeStr, time: `${timeStr}, ${heightStr}` }));
                summary.push(`${this.cm.t('reports.tides')}: ${typeStr} ${timeStr}`);
            }
        }
        
        if (analysisResults.sailRecommendations && config.includeSailRecommendations !== false) {
            const sail = analysisResults.sailRecommendations;
            if (sail.adjustments && sail.adjustments.length > 0) {
                const highPri = sail.adjustments.filter(adj => adj.priority === 'high');
                if (highPri.length > 0) {
                    parts.push(`${this.cm.t('reports.sail')}: ${highPri.map(adj => adj.action).join(', ')}`);
                    summary.push(`${this.cm.t('reports.sail')}: ${this.cm.t('reports.recommendations_count', { count: highPri.length })}`);
                }
            }
        }
        
        if (analysisResults.tankLevels && config.includeTankLevels !== false) {
            const tanks = analysisResults.tankLevels;
            const criticalTanks = Object.entries(tanks).filter(([_, tank]) => tank.margin < 10);
            const lowTanks = Object.entries(tanks).filter(([_, tank]) => tank.status === 'low');
            
            if (criticalTanks.length > 0) {
                parts.push(`${this.cm.t('reports.tanks')}: ${criticalTanks.map(([id, tank]) => `${tank.type} ${tank.level}%`).join(', ')}`);
                summary.push(`${this.cm.t('reports.tanks')}: ${this.cm.t('reports.tanks_critical', { count: criticalTanks.length })}`);
            } else if (lowTanks.length > 0) {
                summary.push(`${this.cm.t('reports.tanks')}: ${this.cm.t('reports.tanks_low', { count: lowTanks.length })}`);
            } else if (Object.keys(tanks).length > 0) {
                summary.push(`${this.cm.t('reports.tanks')}: ${this.cm.t('reports.tanks_good')}`);
            }
        }
        
        if (analysisResults.batteryLevels && config.includeBatteryLevels !== false) {
            const batteries = analysisResults.batteryLevels;
            const lowBatteries = Object.entries(batteries).filter(([_, b]) => 
                b.status === 'low' || b.status === 'critical'
            );
            
            if (lowBatteries.length > 0) {
                const info = lowBatteries.map(([id, b]) => {
                    const vals = [];
                    if (b.capacity !== null) vals.push(`${b.capacity}%`);
                    if (b.voltage !== null) vals.push(`${b.voltage}V`);
                    return `${id} ${vals.join(' ')}`;
                }).join(', ');
                parts.push(`${this.cm.t('reports.batteries')}: ${info}`);
                summary.push(`${this.cm.t('reports.batteries')}: ${this.cm.t('reports.batteries_attention', { count: lowBatteries.length })}`);
            } else if (Object.keys(batteries).length > 0) {
                summary.push(`${this.cm.t('reports.batteries')}: ${this.cm.t('reports.batteries_good')}`);
            }
        }
        
        let confidence = 0.5;
        if (analysisResults.weather) confidence += 0.2;
        if (analysisResults.tides) confidence += 0.1;
        if (analysisResults.sailRecommendations) confidence += 0.1;
        if (Object.keys(analysisResults.tankLevels || {}).length > 0) confidence += 0.05;
        if (Object.keys(analysisResults.batteryLevels || {}).length > 0) confidence += 0.05;
        
        const baseMessage = this.cm.t('general.startup_complete');
        
        return {
            speech: parts.length > 0 ? `${baseMessage}. ${parts.join('. ')}` : baseMessage,
            summary: summary.length > 0 ? summary.join('; ') : baseMessage,
            confidence: Math.min(1.0, confidence)
        };
    }

    /**
     * Analyze logbook entries to provide insights and recommendations
     */
    async analyzeLogbookEntries(entries, vesselData, context) {
        try {
            if (!entries || entries.length === 0) {
                return {
                    speech: this.cm.t('logbook.no_entries'),
                    summary: this.cm.t('logbook.no_entries'),
                    confidence: 1.0,
                    insights: [],
                    recommendations: []
                };
            }

            const stats = this.calculateLogbookStatistics(entries);
            
            let aiAnalysis = null;
            if (await this.llm.checkConnectionAsync()) {
                const prompt = this.buildLogbookAnalysisPrompt(entries, stats, vesselData, context);
                try {
                    aiAnalysis = await this.llm.generateCompletion(prompt, {
                        temperature: 0.7
                    });
                } catch (error) {
                    this.app.debug('LLM logbook analysis failed:', error.message);
                }
            }

            const insights = [];
            const recommendations = [];
            const nmLabel = this.cm.t('units.nm_abbr');
            const ktsLabel = this.cm.t('units.knots');
            const hrsLabel = this.cm.t('units.hours');

            if (stats.totalDistance > 0) {
                insights.push(`${this.cm.t('logbook.distance')}: ${stats.totalDistance.toFixed(1)} ${nmLabel}`);
            }
            if (stats.averageSpeed > 0) {
                insights.push(`${this.cm.t('logbook.avg_speed')}: ${stats.averageSpeed.toFixed(1)} ${ktsLabel}`);
            }
            if (stats.weatherTrends?.windIncreasing) {
                insights.push(this.cm.t('logbook.wind_increasing'));
                recommendations.push(this.cm.t('logbook.monitor_weather'));
            }
            if (stats.engineHours > 0) {
                insights.push(`${this.cm.t('logbook.engine_hours')}: ${stats.engineHours.toFixed(1)} ${hrsLabel}`);
                if (stats.engineHours > 50) {
                    recommendations.push(this.cm.t('logbook.engine_maintenance'));
                }
            }
            if (stats.entryFrequency < 4) {
                recommendations.push(this.cm.t('logbook.entry_frequency'));
            }

            const speechParts = [];
            speechParts.push(this.cm.t('logbook.analysis_count', { count: entries.length }));
            if (stats.totalDistance > 0) {
                speechParts.push(`${stats.totalDistance.toFixed(1)} ${nmLabel}`);
            }
            if (insights.length > 0) {
                speechParts.push(insights.slice(0, 2).join('. '));
            }

            // Store logbook stats as brain memory for next analysis
            this.logbookMemory.performanceBaseline = {
                avgSpeed: stats.averageSpeed,
                totalDistance: stats.totalDistance,
                engineHours: stats.engineHours,
                windTrend: stats.weatherTrends?.windIncreasing ? 'increasing' : 'stable',
                updatedAt: new Date().toISOString()
            };

            return {
                speech: speechParts.join('. '),
                summary: this.cm.t('logbook.analysis_count', { count: entries.length }),
                confidence: aiAnalysis ? 0.9 : 0.7,
                insights,
                recommendations,
                statistics: stats,
                aiAnalysis: aiAnalysis || this.cm.t('general.ai_unavailable'),
                entriesAnalyzed: entries.length
            };

        } catch (error) {
            this.app.error(`Error analyzing logbook entries: ${error.message}`);
            throw error;
        }
    }

    /** Entries oldest first (the logbook lists the newest first) */
    _chronological(entries) {
        const time = entry => Date.parse(entry.datetime || entry.date || entry.timestamp) || 0;
        return [...entries].sort((a, b) => time(a) - time(b));
    }

    /**
     * Calculate statistics from logbook entries, in any order
     */
    calculateLogbookStatistics(unordered) {
        const entries = this._chronological(unordered || []);
        const stats = {
            totalDistance: 0,
            averageSpeed: 0,
            engineHours: 0,
            entryFrequency: 0,
            weatherTrends: {
                windIncreasing: false,
                averageWindSpeed: 0
            }
        };

        if (entries.length === 0) {
            return stats;
        }

        let previousLog = null;
        let totalSpeed = 0;
        let speedCount = 0;
        let totalWind = 0;
        let windCount = 0;
        let firstEngineHours = null;
        let lastEngineHours = null;

        for (const entry of entries) {
            // Distance covered: what the log gained (a reset log starts again)
            if (Number.isFinite(entry.log)) {
                if (previousLog !== null && entry.log > previousLog) {
                    stats.totalDistance += entry.log - previousLog;
                }
                previousLog = entry.log;
            }

            // Speed
            if (entry.speed?.sog && typeof entry.speed.sog === 'number') {
                totalSpeed += entry.speed.sog;
                speedCount++;
            }

            // Wind
            if (entry.wind?.speed && typeof entry.wind.speed === 'number') {
                totalWind += entry.wind.speed;
                windCount++;
            }

            // Engine hours
            if (entry.engine?.hours && typeof entry.engine.hours === 'number') {
                if (firstEngineHours === null) {
                    firstEngineHours = entry.engine.hours;
                }
                lastEngineHours = entry.engine.hours;
            }
        }

        // Calculate averages
        if (speedCount > 0) {
            stats.averageSpeed = totalSpeed / speedCount;
        }

        if (windCount > 0) {
            stats.weatherTrends.averageWindSpeed = totalWind / windCount;
            // Check if wind is increasing (last 3 entries vs first 3 entries)
            if (entries.length >= 6) {
                const firstThreeWind = entries.slice(0, 3)
                    .filter(e => e.wind?.speed)
                    .reduce((sum, e) => sum + e.wind.speed, 0) / 3;
                const lastThreeWind = entries.slice(-3)
                    .filter(e => e.wind?.speed)
                    .reduce((sum, e) => sum + e.wind.speed, 0) / 3;
                stats.weatherTrends.windIncreasing = lastThreeWind > firstThreeWind * 1.2;
            }
        }

        // Engine hours delta
        if (firstEngineHours !== null && lastEngineHours !== null) {
            stats.engineHours = Math.max(0, lastEngineHours - firstEngineHours);
        }

        // Entry frequency (entries per day)
        if (entries.length >= 2) {
            const firstDate = new Date(entries[0].datetime || entries[0].date);
            const lastDate = new Date(entries[entries.length - 1].datetime || entries[entries.length - 1].date);
            const daysDiff = (lastDate - firstDate) / (1000 * 60 * 60 * 24);
            if (daysDiff > 0) {
                stats.entryFrequency = entries.length / daysDiff;
            }
        }

        return stats;
    }

    /**
     * Build a prompt for LLM to analyze logbook entries
     */
    buildLogbookAnalysisPrompt(entries, stats, vesselData, context) {
        const recentEntries = this._chronological(entries).slice(-5).map(entry => ({
            datetime: entry.datetime || entry.date,
            position: entry.position,
            speed: entry.speed?.sog,
            wind: entry.wind,
            text: entry.text,
            author: entry.author
        }));

        return `Logbook: ${entries.length} entries, ` +
            `${stats.totalDistance.toFixed(1)} NM covered, ` +
            `avg ${stats.averageSpeed.toFixed(1)} kts, ` +
            `engine ${stats.engineHours.toFixed(1)}h. ` +
            `Recent: ${JSON.stringify(recentEntries)}. ` +
            `Vessel: ${vesselData.speed?.toFixed(1) || '?'} kts at ` +
            `${vesselData.position?.latitude?.toFixed(4)}, ${vesselData.position?.longitude?.toFixed(4)}. ` +
            `Analyse voyage progress, patterns, and recommendations.`;
    }
    // ────────── LOGBOOK AS PERSISTENT MEMORY ──────────

    /**
     * Load persistent context from logbook on startup.
     */
    async _loadLogbookMemory() {
        try {
            if (!this.logbookManager) return;

            const entries = this._chronological(await this.logbookManager.getAnalysisEntries() || []);
            if (entries.length === 0) {
                this.app.debug('No logbook entries to load memory from');
                return;
            }

            // Extract performance baseline from recent entries
            const stats = this.calculateLogbookStatistics(entries.slice(-20));
            this.logbookMemory.performanceBaseline = {
                avgSpeed: stats.averageSpeed,
                totalDistance: stats.totalDistance,
                engineHours: stats.engineHours,
                windTrend: stats.weatherTrends?.windIncreasing ? 'increasing' : 'stable',
                updatedAt: new Date().toISOString()
            };

            // Extract recent alerts summary
            const alertEntries = entries.filter(e =>
                e.entryType === 'alert' || e.entryType === 'safety'
            ).slice(-5);
            if (alertEntries.length > 0) {
                this.logbookMemory.recentAlertsSummary = alertEntries.map(e => ({
                    type: e.entryType,
                    summary: e.summary,
                    timestamp: e.timestamp || e.datetime
                }));
            }

            this.logbookMemory.loadedAt = new Date().toISOString();
            this.app.debug(`Logbook memory loaded: ${entries.length} entries analyzed`);

        } catch (error) {
            this.app.debug('Failed to load logbook memory, starting fresh:', error.message);
        }
    }

    /**
     * Get logbook memory context for analysis enrichment.
     * @returns {object} Compact context from persistent logbook memory
     */
    getLogbookContext() {
        return {
            performanceBaseline: this.logbookMemory.performanceBaseline,
            recentAlerts: this.logbookMemory.recentAlertsSummary,
            lastWeatherBaseline: this.logbookMemory.lastWeatherBaseline,
            keelPosition: this.logbookMemory.keelPosition
        };
    }

    /**
     * Navigation context for analysers, enriched with persistent logbook memory
     * (previous-trip baselines) under a `logbook` key. Additive: existing consumers
     * that read context.profile/destination are unaffected.
     * @returns {object}
     */
    _enrichedContext() {
        return {
            ...this.memoryManager.getContext(),
            mode: this.state.mode,
            ais: this.state.lastAISCheck,
            logbook: this.getLogbookContext()
        };
    }

    /**
     * Great-circle distance in nautical miles between two positions.
     */
    _haversineNM(from, to) {
        if (!from || !to) return 0;
        const R = 3440.065; // Earth radius in nautical miles
        const toRad = (d) => d * Math.PI / 180;
        const dLat = toRad(to.latitude - from.latitude);
        const dLon = toRad(to.longitude - from.longitude);
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(from.latitude)) * Math.cos(toRad(to.latitude)) * Math.sin(dLon / 2) ** 2;
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    /**
     * Assemble a unified situation snapshot from every available source
     * (vessel, wind, weather assessment, tide, AIS, destination, mode). Used to feed
     * the holistic copilot briefing. Cheap: reuses the last weather assessment when
     * available and never triggers an LLM call here.
     * @returns {Promise<object>}
     */
    async buildSituation() {
        const vesselData = await this.signalkProvider.getVesselData();
        const context = this._enrichedContext();

        // Tide (cached)
        let tide = null;
        try { tide = await this.tidesProvider?.getTideData(); } catch { /* optional */ }

        // Weather + assessment, fresh: the forecast is cached by the provider
        // and assessConditions is pure, so this costs nothing. The last stored
        // analysis is only a fallback (it may date from before any data came in).
        let weatherData = null;
        let assessment = null;
        if (vesselData.position) {
            try {
                weatherData = await this.weatherProvider.getWeatherData(vesselData.position);
                if (weatherData?.current) {
                    assessment = this.meteoAnalyzer.assessConditions(weatherData, tide, vesselData);
                }
            } catch { /* weather optional */ }
        }
        const last = this.state.lastWeatherAnalysis;
        if (!assessment && last?.weatherData && last?.assessment) {
            weatherData = last.weatherData;
            assessment = last.assessment;
        }

        // AIS (fresh, pure computation)
        let ais = this.state.lastAISCheck;
        let nearest = null;
        try {
            // Pure analysis: checkCollisionRisks would mark the targets as
            // announced and silence the automatic watch about them
            const targets = this.aisAnalyzer.analyzeTargets(vesselData);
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
        const dest = this._destination(context);
        if (dest && vesselData.position) {
            const distanceNM = this._haversineNM(vesselData.position, dest);
            const bearing = Math.round(this.calculateBearing(vesselData.position, dest));
            const sog = vesselData.speed || 0;
            const etaHours = distanceNM > 0 && sog > 0.5 ? distanceNM / sog : null;
            destination = {
                name: dest.name,
                distanceNM: Math.round(distanceNM * 10) / 10,
                bearing,
                etaHours: etaHours != null ? Math.round(etaHours * 10) / 10 : null
            };
        }

        const cur = weatherData?.current || {};
        const windDirection = finiteOrNull(vesselData.wind?.direction) ?? finiteOrNull(cur.windDirection);
        return {
            mode: this.state.mode,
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

    /**
     * Produce a holistic, spoken situation briefing (LLM synthesis of buildSituation()).
     * @returns {Promise<{speech:string, text:string}|null>}
     */
    async generateSituationBriefing() {
        const situation = await this.buildSituation();
        return this.llm.generateBriefing(situation);
    }
}

module.exports = OrchestratorBrain;