/**
 * Safety watch: what must be seen and said whatever else goes wrong.
 *
 * Depth, collisions, distress beacons, the alarms of the boat and system
 * failures, each checked on a timer of its own. It depends neither on the AI
 * model, nor on the logbook, nor on the weather: those are told afterwards and
 * never waited for. A check that keeps failing is itself an alarm.
 */
const { textUtils, finiteOrNull } = require('../common');
const oneAtATime = require('../common/one-at-a-time');
const SpokenLog = require('../common/spoken-log');
const ModeManager = require('../brain/mode-manager');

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

/** A distress beacon is said this many times, this far apart */
const DISTRESS_REPEATS = 3;
const DISTRESS_REPEAT_MS = 2 * 60_000;

/** Signal K notification states → voice priorities. */
const VOICE_PRIORITY = { emergency: 'critical', alarm: 'high' };

/** Least time between two logbook entries about the same alert, and about the same vessel. */
const LOG_REPEAT_MS = 30 * 60_000;

class SafetyWatch {
    /**
     * @param {object} app
     * @param {object} config
     * @param {object} deps
     * @param {object} deps.state         shared with the brain: mode, dnd, counters for the status
     * @param {function(string, object)} deps.log  writes to the logbook; not waited for
     * @param {function(): object} deps.context    navigation context for the analysers
     * @param {function(): boolean} deps.isUnderway
     */
    constructor(app, config, deps) {
        this.app = app;
        this.config = config;
        this.state = deps.state;
        this.cm = deps.configManager;
        this.voice = deps.voice;
        this.signalkProvider = deps.signalkProvider;
        this.tidesProvider = deps.tidesProvider;
        this.memoryManager = deps.memoryManager;
        this.anchorPlugin = deps.anchorPlugin;
        this.modeManager = deps.modeManager;
        this.alertAnalyzer = deps.alertAnalyzer;
        this.aisAnalyzer = deps.aisAnalyzer;
        // Which collision alerts are said and logged (busy waters grouped)
        this.aisTraffic = deps.aisTraffic;
        this.failurePredictor = deps.failurePredictor;
        this._context = deps.context;
        this._isUnderway = deps.isUnderway;
        // A logbook that hangs or fails must not hold up a check
        this._log = (type, result) => { Promise.resolve(deps.log(type, result)).catch(() => {}); };

        const every = (key, seconds) => (config.schedules?.[key] || seconds) * 1000;
        this.schedules = {
            alertCheck: every('alertCheck', 30),
            aisCheck: every('aisCheck', 15),
            depthCheck: every('depthCheck', 15),
            failureCheck: every('failureCheck', 60)
        };
        this.timers = {};

        for (const task of ['checkAIS', 'checkFailures', 'checkDepthSafety']) {
            this[task] = oneAtATime(this[task].bind(this));
        }
        // Safety checks: name → { failures, lastSuccess, dead }
        this._watches = new Map();
        this._explaining = false;
        // Alerts being processed, by notification path
        this._alertsInProgress = new Set();
        this._spoken = new SpokenLog((config.alerts?.suppressionMinutes ?? 5) * 60_000);
        // Last time each vessel's collision alarm was logged (by MMSI or name)
        this._aisLogbookCooldown = new Map();

        // Instruments the safety checks rely on: path → { timestamp, at }
        this._instruments = new Map();
        this._silentChecks = new Set();

        // Distress beacons being received: mmsi → { at, said, located }
        this._distress = new Map();
    }

    /** First checks now, then each on its own timer */
    start() {
        const checks = { alertCheck: () => this.checkAlerts(), depthCheck: () => this.checkDepthSafety() };
        if (this.config.ais?.enabled !== false) checks.aisCheck = () => this.checkAIS();
        if (this.config.failurePrediction?.enabled !== false) checks.failureCheck = () => this.checkFailures();
        for (const [name, check] of Object.entries(checks)) {
            this.timers[name] = setInterval(check, this.schedules[name]);
            check();
        }
    }

    stop() {
        Object.values(this.timers).forEach(timer => clearInterval(timer));
        this.timers = {};
        // Nobody would clear these alarms any more
        this._checkDistressBeacons([]);
        this.clearDepthNotification();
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
        } else if (!this._silentChecks.has(check) && this._spoken.isNews(`lost:${check}`, check, repeatMs)) {
            // A contact that comes and goes is not said each time, only later
            this._silentChecks.add(check);
            this.voice.announce(this.cm.t(check), 'high', { safety: true });
        }
    }

    /** A safety check ran to its end */
    watchOk(name) {
        const recovered = this._watches.get(name)?.dead;
        this._watches.set(name, { failures: 0, lastSuccess: new Date().toISOString(), dead: false });
        if (recovered && !this._deadWatches().length) this.app.setPluginStatus?.('Running');
    }

    /**
     * A safety check threw. Once may be odd data; in a row it no longer
     * watches anything, and the crew must know.
     */
    watchFailed(name, error) {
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
        if (this._spoken.isNews(`watch:${name}`, name, WATCH_REPEAT_MS)) {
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
            this.watchOk('depth');
        } catch (error) {
            this.watchFailed('depth', error);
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
            this.clearDepthNotification();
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
            this.clearDepthNotification();
        } else if (level !== previous) {
            const message = this.cm.t(`depth.${level}`, { depth: value.toFixed(1) });
            this._writeDepthNotification(level, message, value);
            // Said when it gets worse; coming back up from an alarm is no news
            if (previous !== 'alarm') {
                this.voice.announce(message, level === 'alarm' ? 'critical' : 'high', { safety: true });
            }
        }
    }

    clearDepthNotification() {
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
            if (this.state.depthAlertLevel === 'alarm' || !ahead || ahead.depth >= warnThreshold) this.clearDepthNotification();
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
     * Check AIS targets for collision risks.
     * Runs frequently (every 15s) to detect developing situations early.
     */
    async checkAIS() {
        if (!this.state.started) return;

        try {
            await this._checkTraffic();
            this.watchOk('ais');
        } catch (error) {
            this.watchFailed('ais', error);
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
                this._log('safety', { summary: message, confidence: 0.9, aisTargets: gate.group.count });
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
                if (Date.now() - lastLogged < LOG_REPEAT_MS) continue;
                this._aisLogbookCooldown.set(key, Date.now());

                this._log('safety', {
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
                this._log('safety', { summary: written, confidence: 0.95, aisTarget: beacon.name });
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
            const context = this._context();

            this.state.alertsActive = notifications.filter(n =>
                n.state === 'alarm' || n.state === 'emergency'
            ).length;

            // Side by side: a minor alert the LLM is rewording must not hold
            // up an alarm, now or at the next check
            const errors = await Promise.all(notifications.map(n => this._processNotification(n, vesselData, context)));
            const error = errors.find(Boolean);
            if (error) throw error;
            this.watchOk('alerts');
        } catch (error) {
            this.watchFailed('alerts', error);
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
                if (this._spoken.isNews(key, key, LOG_REPEAT_MS)) {
                    this._log('alert', result);
                }
            }
            return null;
        } catch (error) {
            // An alarm that cannot be analysed is said as it came
            if (urgent && this.alertAnalyzer.speaksAlarms() && !this.signalkProvider.isAnswered(path)
                && this._spoken.isNews(`raw:${path}`, notification.state, WATCH_REPEAT_MS)) {
                const message = typeof notification.message === 'string' ? notification.message : path.replace(/^notifications\./, '');
                this.voice.announce(message, 'critical', { safety: true });
            }
            return error;
        } finally {
            this._alertsInProgress.delete(path);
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
            this.watchOk('failures');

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
            this._log('maintenance', {
                summary,
                confidence: 0.9,
                issues: result.issues,
                warnings: result.warnings
            });

            // The LLM's explanation comes after, and the next checks do not wait
            // for it: it takes a minute on the Pi. Nobody needs it alongside
            if (this._isUnderway() && this.state.dnd === 'off') this._explainFailure(vesselData, result);
        } catch (error) {
            this.watchFailed('failures', error);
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
}

module.exports = SafetyWatch;
