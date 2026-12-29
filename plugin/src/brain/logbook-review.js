/**
 * Reads the logbook back: statistics and advice for the crew, and what earlier
 * trips tell the other analyses.
 */
class LogbookReview {
    constructor(app, { llm, logbookManager, configManager }) {
        this.app = app;
        this.llm = llm;
        this.logbookManager = logbookManager;
        this.cm = configManager;
        // Loaded from the logbook at startup
        this.memory = {
            lastWeatherBaseline: null,
            performanceBaseline: null,
            recentAlertsSummary: null,
            keelPosition: null,
            loadedAt: null
        };
    }

    /**
     * Analyze logbook entries to provide insights and recommendations
     */
    async analyze(entries, vesselData, context) {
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

            const stats = this.statistics(entries);
            
            let aiAnalysis = null;
            if (await this.llm.checkConnectionAsync()) {
                const prompt = this._prompt(entries, stats, vesselData, context);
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
            this.memory.performanceBaseline = {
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
    statistics(unordered) {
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
    _prompt(entries, stats, vesselData, context) {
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

    /**
     * Load persistent context from logbook on startup.
     */
    async load() {
        try {
            const entries = this._chronological(await this.logbookManager.getAnalysisEntries() || []);
            if (entries.length === 0) {
                this.app.debug('No logbook entries to load memory from');
                return;
            }

            // Extract performance baseline from recent entries
            const stats = this.statistics(entries.slice(-20));
            this.memory.performanceBaseline = {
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
                this.memory.recentAlertsSummary = alertEntries.map(e => ({
                    type: e.entryType,
                    summary: e.summary,
                    timestamp: e.timestamp || e.datetime
                }));
            }

            this.memory.loadedAt = new Date().toISOString();
            this.app.debug(`Logbook memory loaded: ${entries.length} entries analyzed`);

        } catch (error) {
            this.app.debug('Failed to load logbook memory, starting fresh:', error.message);
        }
    }

    /**
     * Get logbook memory context for analysis enrichment.
     * @returns {object} Compact context from persistent logbook memory
     */
    getContext() {
        return {
            performanceBaseline: this.memory.performanceBaseline,
            recentAlerts: this.memory.recentAlertsSummary,
            lastWeatherBaseline: this.memory.lastWeatherBaseline,
            keelPosition: this.memory.keelPosition
        };
    }
}

module.exports = LogbookReview;
