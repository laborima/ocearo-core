/**
 * Orchestrator Brain Module
 *
 * The scheduled analyses (weather, sail trim, racing, navigation points), the
 * mode of the boat and do-not-disturb. The safety watch runs on its own in
 * src/safety; the modules next to this one hold what an analysis says.
 */
const { finiteOrNull, normaliseDestination } = require('../common');
const { bearingBetween } = require('../common/geo');
const oneAtATime = require('../common/one-at-a-time');
const SpokenLog = require('../common/spoken-log');
const AlertAnalyzer = require('../analyses/alert');
const MeteoAnalyzer = require('../analyses/meteo');
const SailCourseAnalyzer = require('../analyses/sailcourse');
const SailSettingsAnalyzer = require('../analyses/sailsettings');
const AISAnalyzer = require('../analyses/ais');
const FailurePredictor = require('../analyses/failure');
const RoutePlanner = require('../analyses/route');
const RacingAnalyzer = require('../analyses/racing');
const AnchorPlugin = require('../anchor/anchor-plugin');
const AisTrafficGate = require('../analyses/ais-traffic');
const SafetyWatch = require('../safety');
const LogbookReview = require('./logbook-review');
const ModeManager = require('./mode-manager');
const WeatherNews = require('./weather-news');
const { entryOf } = require('./logbook-entry');
const { requestAnalysis } = require('./requests');
const { buildSituation } = require('./situation');
const { performStartupAnalysis } = require('./startup');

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
        this.failurePredictor = new FailurePredictor(app, config, this.llm, this.cm);
        this.routePlanner = new RoutePlanner(app, config, this.llm, this.cm);
        this.racingAnalyzer = new RacingAnalyzer(app, config, this.llm, this.cm, this.weatherProvider);
        
        // Scheduling intervals (ms)
        this.schedules = {
            weatherUpdate: (config.schedules?.weatherUpdate || 300) * 1000,
            sailAnalysis: (config.schedules?.sailAnalysis || 120) * 1000,
            modeCheck: 5 * 1000,
            navPoint: (config.schedules?.navPointMinutes || 30) * 60 * 1000,
            hourlyLogbook: 60 * 60 * 1000, // Fixed at 1 hour
            racingAdvice: (config.schedules?.racingAdviceMinutes || 10) * 60 * 1000
        };
        
        for (const task of ['updateWeather', 'analyzeSailing']) {
            this[task] = oneAtATime(this[task].bind(this));
        }
        // A dangerous heel does not wait for the analysis in progress, which
        // may be a minute into the LLM
        const analyzeSailing = this.analyzeSailing;
        this.analyzeSailing = async () => {
            await this._sayUrgentSail();
            return analyzeSailing();
        };
        this.weatherNews = new WeatherNews();
        this.logbook = new LogbookReview(app, { llm: this.llm, logbookManager: this.logbookManager, configManager: this.cm });
        // Not to repeat the same sail advice every cycle
        this.spoken = new SpokenLog((config.alerts?.suppressionMinutes ?? 5) * 60_000);

        // Timers
        this.timers = {};

        // Whether the last hourly entry was written while stationary (to avoid
        // one entry per hour all night at the dock).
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

        this.safety = new SafetyWatch(app, config, {
            state: this.state,
            configManager: this.cm,
            voice: this.voice,
            signalkProvider: this.signalkProvider,
            tidesProvider: this.tidesProvider,
            memoryManager: this.memoryManager,
            anchorPlugin: this.anchorPlugin,
            modeManager: this.modeManager,
            alertAnalyzer: this.alertAnalyzer,
            aisAnalyzer: this.aisAnalyzer,
            aisTraffic: new AisTrafficGate(config.ais?.traffic || {}),
            failurePredictor: this.failurePredictor,
            log: (type, result) => this.logAnalysisToLogbook(type, result),
            context: () => this.context(),
            isUnderway: () => this.isUnderway()
        });
    }

    /** What the crew really hears from here, for the displays (see SafetyWatch) */
    speaks() {
        return this.safety.speaks();
    }

    /** Safety checks for /health */
    watches() {
        return this.safety.watches();
    }

    /** Handle a manual analysis request (see requests.js) */
    requestAnalysis(type) {
        return requestAnalysis(this, type);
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
                this.safety.watchOk('mode');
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
            this.safety.watchOk('mode');
        } catch (error) {
            this.safety.watchFailed('mode', error);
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
      
        // Start anchor plugin (loads persisted state, resumes monitoring if needed)
        this.anchorPlugin.start();

        if (this.autoMode) {
            const mode = this.modeManager.startupMode(this.anchorPlugin.anchorState.isMonitoring());
            this.state.mode = mode;
            this.state.modeSource = 'startup';
            this.modeManager.setMode(mode, 'startup');
            this.app.debug(`Startup mode: ${mode}`);
        }

        // The safety watch first: nothing slow may come before it
        this.safety.start();
        this.initializeSchedules();

        // Earlier trips, for the analyses; a logbook that does not answer holds nothing up
        this.logbook.load();
        this.performInitialChecks();
        this.logSystemEvent('startup', {
            summary: 'System started',
            mode: this.state.mode,
            boat: this.cm?.boat()?.model || 'unknown',
            confidence: 1.0
        });
        
        // Announce startup via ConfigManager
        const greeting = this.cm ? this.cm.getStartupMessage() : 'System ready.';
        this.voice.speak(greeting);
        
        // Schedule startup analysis if enabled
        if (this.config.startupAnalysis?.enabled !== false) {
            const delayMs = (this.config.startupAnalysis?.delaySeconds || 20) * 1000;
            this.timers.startupAnalysis = setTimeout(() => {
                performStartupAnalysis(this).catch(error => {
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
        
        this.safety.stop();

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

            // Initial sail analysis if underway (non-blocking)
            if (vesselData.speed > 1) {
                this.analyzeSailing().catch(error => {
                    this.app.debug('Initial sail analysis failed, continuing:', error.message);
                });
            }
        } catch (error) {
            this.app.debug('Initial vessel data fetch failed, skipping initial checks:', error.message);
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
            const context = this.context();

            // Perform weather analysis
            const analysis = await this.meteoAnalyzer.analyzeConditions(
                vesselData,
                context
            );

            this.state.lastWeatherAnalysis = analysis;
            if (!analysis.assessment) return;

            // Check for significant changes
            if (this.weatherNews.isWorthSaying(analysis)) {
                this.voice.speak(analysis.analysis?.speech || analysis.speech);
            }

            // Record significant weather, once
            if (this.weatherNews.isWorthLogging(analysis)) {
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
            // Said once, not at every advice due
            if (result.status === 'no_polar') {
                if (!this._noPolarSaid) this.voice.speak(result.speechText, { priority: 'normal' });
                this._noPolarSaid = true;
                return;
            }
            this._noPolarSaid = false;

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
            if (urgent && this.spoken.isNews('sail.urgent', urgent)) {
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
        // A motor boat has no sails to trim
        if (this.cm.boat()?.type === 'motor') return;
        if (this.state.dnd === 'all') return;
        
        try {
            const vesselData = await this.signalkProvider.getVesselData();
            const context = this.context();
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
                const targetBearing = bearingBetween(position, destination);
                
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
                    if (this.spoken.isNews('sail.course', message)) {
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
                if (this.spoken.isNews('sail.settings', settingsMessage)) {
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
            this.safety.clearDepthNotification();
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
            await this.logbookManager.logAnalysis(analysisType, entryOf(result, this.llm.isConnected()));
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
     * Navigation context for analysers, enriched with persistent logbook memory
     * (previous-trip baselines) under a `logbook` key. Additive: existing consumers
     * that read context.profile/destination are unaffected.
     * @returns {object}
     */
    context() {
        return {
            ...this.memoryManager.getContext(),
            mode: this.state.mode,
            ais: this.state.lastAISCheck,
            logbook: this.logbook.getContext()
        };
    }

    /**
     * Produce a holistic, spoken situation briefing (LLM synthesis of buildSituation()).
     * @returns {Promise<{speech:string, text:string}|null>}
     */
    async generateSituationBriefing() {
        const situation = await buildSituation(this);
        return this.llm.generateBriefing(situation);
    }
}

module.exports = OrchestratorBrain;