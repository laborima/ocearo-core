/**
 * Alert Analysis Module
 *
 * Processes SignalK notifications, determines severity, suppresses
 * duplicates, enriches with LLM analysis, and decides speech priority.
 */

/** Minutes before an alert that still holds is said again (see repeatMinutes). */
const EMERGENCY_REPEAT_MINUTES = 2;
const ROUTINE_REPEAT_MINUTES = 30;
/** An alarm that ended and came back: said again, but not at every flicker. */
const NEW_OCCURRENCE_MINUTES = 1;

class AlertAnalyzer {
    constructor(app, config, llm, memory, cm) {
        this.app = app;
        this.config = config;
        this.llm = llm;
        this.memory = memory;
        this.cm = cm;

        // Last time each alert was given: path → { at, level, ended }
        this._lastSent = new Map();
        
        // Signal K notification states, by severity
        this.severityLevels = {
            emergency: 4,
            alarm: 3,
            warn: 2,
            alert: 1,
            normal: 0,
            nominal: 0
        };
        
        // Alert type to category mapping
        this.alertCategories = {
            depth: 'navigation',
            wind: 'weather',
            battery: 'electrical',
            engine: 'propulsion',
            temperature: 'engine',
            weather: 'weather',
            tide: 'navigation',
            collision: 'safety',
            mob: 'safety',
            fire: 'safety'
        };
    }

    /**
     * Process incoming alert
     */
    async processAlert(notification, vesselData) {
        try {
            // Extract alert details
            const alert = this.parseNotification(notification);

            // Signal K keeps a notification per sensor even when all is well
            // (an engine bus publishes dozens in state "normal"): only real
            // alerts are worth an AI analysis, a memory entry or a voice message.
            if (!(this.severityLevels[alert.severity] >= 1)) {
                return null;
            }

            // Answered by the crew on a display (Signal K Notifications API). The
            // server drops the answer by itself when the alarm gets worse.
            if (notification.status?.acknowledged || notification.status?.silenced) {
                return null;
            }

            // Check if similar alert was recently sent
            if (this.shouldSuppress(alert)) {
                this.app.debug(`Suppressing duplicate alert: ${alert.key}`);
                return null;
            }
            this._lastSent.set(alert.key, { at: Date.now(), level: this.severityLevels[alert.severity] });
            
            // Get context for enrichment
            const context = this.memory.getContext();
            
            // Enrich alert with LLM analysis
            const analysis = await this.analyzeAlert(alert, vesselData, context);
            
            // Record alert in memory
            const alertEntry = this.memory.addAlert({
                ...alert,
                analysis,
                vesselData: this.extractRelevantData(vesselData, alert.category)
            });
            
            const speech = analysis?.speech || analysis || alert.message;
            const text = analysis?.text || speech;

            return {
                ...alert,
                ...alertEntry,
                speech,
                text,
                shouldSpeak: this.shouldSpeak(alert)
            };
        } catch (error) {
            // The server's logger prints only its first argument
            this.app.error(`Error processing alert: ${error.message}`);
            return null;
        }
    }

    /**
     * Parse Signal K notification
     */
    parseNotification(notification) {
        const pathParts = notification.path.split('.');
        const category = this.determineCategory(notification);
        
        return {
            key: notification.path,
            type: pathParts[pathParts.length - 1],
            category,
            // getNotifications() gives flat objects; the nested Signal K delta
            // shape is still accepted
            message: notification.message || notification.value?.message || 'Alert',
            severity: notification.state || notification.severity || notification.value?.state || 'normal',
            value: notification.value?.value ?? null,
            timestamp: notification.timestamp || new Date().toISOString()
        };
    }

    /**
     * Determine alert category
     */
    determineCategory(notification) {
        const path = notification.path.toLowerCase();
        
        for (const [key, category] of Object.entries(this.alertCategories)) {
            if (path.includes(key)) {
                return category;
            }
        }
        
        return 'general';
    }

    /**
     * Minutes before the same alert is given again. An emergency comes back
     * until it is dealt with; an alarm follows the configured delay under way;
     * the rest, and alarms alongside, half an hour.
     */
    repeatMinutes(alert) {
        const level = this.severityLevels[alert.severity] || 0;
        if (level >= this.severityLevels.emergency) return EMERGENCY_REPEAT_MINUTES;
        const configured = Number(this.config.alerts?.suppressionMinutes) || 5;
        return level >= this.severityLevels.alarm && this.isUnderway()
            ? configured
            : Math.max(ROUTINE_REPEAT_MINUTES, configured);
    }

    /**
     * Note which alerts are over, so that an alarm coming back is a new one.
     * @param {Array} notifications  all those present now
     */
    noteEnded(notifications) {
        const active = new Set(notifications.filter(n => this.severityLevels[n.state] >= 1).map(n => n.path));
        for (const [key, last] of this._lastSent) {
            if (!active.has(key)) last.ended = true;
        }
    }

    /**
     * Check if alert should be suppressed: given recently, and not getting worse
     */
    shouldSuppress(alert) {
        if (!alert.key) return false;
        const level = this.severityLevels[alert.severity];
        let minutes = this.repeatMinutes(alert);
        const last = this._lastSent.get(alert.key);
        if (last) {
            if (last.ended && level >= this.severityLevels.alarm) minutes = NEW_OCCURRENCE_MINUTES;
            return level <= last.level && Date.now() - last.at < minutes * 60_000;
        }
        // Given before a restart of the plugin
        return !!this.memory?.wasRecentlySent(alert.type, alert.key, minutes,
            sent => this.severityLevels[sent.severity] >= level);
    }

    /**
     * Analyze alert with LLM. A warning or worse is said as it is, at once: a
     * generation takes up to a minute on a Raspberry Pi.
     */
    async analyzeAlert(alert, vesselData, context) {
        const mode = this.config.alertMode || 'smart';
        
        if (mode === 'basic' || this.severityLevels[alert.severity] >= this.severityLevels.warn) {
            const message = this.getBasicAlertMessage(alert);
            return { speech: message, text: message };
        }
        
        if (mode === 'smart' || mode === 'verbose') {
            try {
                const result = await this.llm.processAlert(alert, vesselData, context);
                return result;
            } catch (error) {
                this.app.debug(`LLM analysis failed, using basic message: ${error.message}`);
                const fallback = this.getBasicAlertMessage(alert);
                return { speech: fallback, text: fallback };
            }
        }
        
        return alert.message;
    }

    /**
     * Get basic alert message: what the sensor says, else what its type means
     */
    getBasicAlertMessage(alert) {
        const message = alert.message && alert.message !== 'Alert' ? alert.message : null;
        const hasValue = alert.value !== undefined && alert.value !== null;
        const value = Number.isFinite(alert.value) ? Math.round(alert.value * 10) / 10 : alert.value;

        if (message) {
            return hasValue
                ? this.cm.t('alerts.generic', { message, value })
                : this.cm.t('alerts.message', { message });
        }

        const typeKey = `alerts.${alert.type}`;
        const typed = hasValue ? this.cm.t(typeKey, { value }) : typeKey;
        return typed === typeKey
            ? this.cm.t('alerts.message', { message: String(alert.type).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() })
            : typed;
    }

    /**
     * Is the vessel actually under way?
     *
     * Reads `navigation.state` (published by the autostate plugin). When the
     * state is unknown we assume under way, so a missing plugin can never
     * silence a real alert.
     * @returns {boolean}
     */
    isUnderway() {
        const mode = this.getMode?.();
        if (mode === 'moored' || mode === 'anchored') return false;
        try {
            const node = this.app?.getSelfPath?.('navigation.state');
            const state = (node && typeof node === 'object' && 'value' in node) ? node.value : node;
            if (typeof state !== 'string') return true;
            return !['moored', 'anchored'].includes(state);
        } catch {
            return true;
        }
    }

    /** @returns {boolean} true for depth / shallow water / AIS proximity alerts */
    isDepthOrCollision(alert) {
        return /depth|shallow|closestapproach|collision|\bcpa\b/i.test(String(alert?.key || ''));
    }

    /** Whether the settings let the alarms be spoken at all */
    speaksAlarms() {
        return this.config.alertMode !== 'silent' && this.config.alerts?.speakAlarms !== false;
    }

    /**
     * Determine if alert should be spoken
     */
    shouldSpeak(alert) {
        const mode = this.config.alertMode || 'smart';

        if (!this.speaksAlarms()) {
            return false;
        }

        // Alongside or at anchor, shallow water and close passes are the normal
        // state of affairs: instruments' depth and CPA alarms stay silent there
        // (ocearo-core handles the depth at anchor itself, once per anchorage)
        if (!this.isUnderway() && this.isDepthOrCollision(alert)) {
            return false;
        }

        // Always speak high severity alerts
        if (this.severityLevels[alert.severity] >= 2) {
            return true;
        }

        // Alongside or at anchor the running commentary that is useful offshore
        // is just noise — every depth and tide notification in a harbour or a
        // buoyed approach channel used to be spoken. Keep safety, drop the rest.
        // Alarms and warnings already returned true above, so nothing that
        // matters is lost here.
        if (!this.isUnderway()) {
            return alert.category === 'safety';
        }

        // In verbose mode, speak all alerts
        if (mode === 'verbose') {
            return true;
        }

        // In smart mode, speak based on category importance
        const importantCategories = ['safety', 'navigation', 'weather'];
        return importantCategories.includes(alert.category);
    }

    /**
     * Extract relevant vessel data for alert context
     */
    extractRelevantData(vesselData, category) {
        const relevant = {};
        
        switch (category) {
            case 'navigation':
                relevant.depth = vesselData.depth;
                relevant.speed = vesselData.speed;
                relevant.heading = vesselData.heading;
                break;
            case 'weather':
                relevant.wind = vesselData.wind;
                relevant.speed = vesselData.speed;
                break;
            case 'electrical':
                relevant.battery = vesselData.battery;
                break;
            case 'propulsion':
                relevant.engine = vesselData.engine;
                relevant.speed = vesselData.speed;
                break;
            default:
                // Include basic data for all alerts
                relevant.speed = vesselData.speed;
                relevant.position = vesselData.position;
        }
        
        return relevant;
    }

    /**
     * Get alert summary for speech
     */
    getAlertSummary(alerts = []) {
        if (!alerts || alerts.length === 0) {
            return this.cm.t('alerts.no_alerts');
        }

        const count = alerts.length;
        const summary = this.cm.t('alerts.count', { count });
        
        // Add details for up to 3 most recent alerts
        const details = alerts.slice(0, 3).map(alert => {
            return this.getBasicAlertMessage(alert);
        });
        
        return `${summary}. ${details.join('. ')}`;
    }

    /**
     * Get alert statistics
     */
    getStatistics(hours = 24) {
        const recent = this.memory.getRecentAlerts(hours * 60);
        const byCategory = {};
        const bySeverity = {};
        
        recent.forEach(alert => {
            // Count by category
            byCategory[alert.category] = (byCategory[alert.category] || 0) + 1;
            
            // Count by severity
            bySeverity[alert.severity] = (bySeverity[alert.severity] || 0) + 1;
        });
        
        return {
            total: recent.length,
            byCategory,
            bySeverity,
            recentAlerts: recent.slice(-10) // Last 10 alerts
        };
    }
}

module.exports = AlertAnalyzer;
