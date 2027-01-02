/**
 * ConfigManager — Central configuration and i18n system.
 *
 * Loads:
 * - Locale files (config/locales/{lang}.json)    → all human-readable strings
 * - Actions      (config/actions.json)           → trim guides, reef rules, safety triggers
 *
 * Provides:
 * - t(key, params)        → translated string with variable interpolation
 * - boat()                → the boat's profile given by the crew, null without one
 * - actions()             → actions configuration object
 * - polar(tws, twa)       → boat speed from the boat's polar, null without one
 * - getWindStrength(kts)  → wind strength category
 * - getPointOfSail(twa)   → point of sail name
 * - getTrim(pointOfSail)  → trim guide for given point of sail
 * - getSailSelection(ws)  → headsail/main selection for wind strength
 */

const path = require('path');
const fs = require('fs');

const { createPolar } = require('../common/boat.cjs');

const CONFIG_DIR = path.resolve(__dirname, '../../config');

class ConfigManager {
    /**
     * @param {object} app    SignalK app object (for debug logging)
     * @param {object} opts   { language: 'fr', boat: profile (see common/boat.cjs), personality: 'jarvis' }
     */
    constructor(app, opts = {}) {
        this.app = app;
        this.language = opts.language || 'fr';
        this.personality = opts.personality || 'jarvis';

        this._locales = {};
        this._actions = {};

        this.setBoat(opts.boat);
        this._load();
    }

    /**
     * Load all JSON config files.
     */
    _load() {
        this._locales = this._loadJson(`locales/${this.language}.json`, {});
        this._actions = this._loadJson('actions.json', {});

        // Also preload fallback locale (en) if current is not en
        if (this.language !== 'en') {
            this._fallbackLocale = this._loadJson('locales/en.json', {});
        } else {
            this._fallbackLocale = this._locales;
        }

        this._debug(`ConfigManager loaded: lang=${this.language}, personality=${this.personality}`);
    }

    /**
     * Load a JSON file from the config directory.
     * @param {string} relativePath  Path relative to config/
     * @param {*} fallback           Fallback value if file not found
     * @returns {object}
     */
    _loadJson(relativePath, fallback) {
        const fullPath = path.join(CONFIG_DIR, relativePath);
        try {
            const raw = fs.readFileSync(fullPath, 'utf8');
            return JSON.parse(raw);
        } catch (error) {
            this._debug(`Config file not found or invalid: ${relativePath} — ${error.message}`);
            return fallback;
        }
    }

    // ─────────── I18N ───────────

    /**
     * Translate a dotted key with optional variable interpolation.
     *
     * @param {string} key     Dotted key, e.g. 'weather.beaufort.5' or 'sail.advice.reef_needed'
     * @param {object} params  Variables to interpolate, e.g. { speed: 25 }
     * @returns {string}       Translated string, or key itself if not found
     *
     * @example
     *   t('weather.alerts.high_wind', { speed: 30 })
     *   // → "Alerte : vent fort à 30 nœuds"
     */
    t(key, params) {
        let value = this._resolve(this._locales, key);
        if (value === undefined || value === null) {
            value = this._resolve(this._fallbackLocale, key);
        }
        if (value === undefined || value === null) {
            return key;
        }
        if (typeof value !== 'string') {
            return String(value);
        }
        if (params) {
            return this._interpolate(value, params);
        }
        return value;
    }

    /**
     * Resolve a dotted path in a nested object.
     * @param {object} obj  Root object
     * @param {string} path Dotted path
     * @returns {*}
     */
    _resolve(obj, dotPath) {
        if (!obj || !dotPath) return undefined;
        const parts = dotPath.split('.');
        let current = obj;
        for (const part of parts) {
            if (current === undefined || current === null) return undefined;
            current = current[part];
        }
        return current;
    }

    /**
     * Interpolate {variable} placeholders in a string.
     * @param {string} template
     * @param {object} params
     * @returns {string}
     */
    _interpolate(template, params) {
        return template.replace(/\{(\w+)\}/g, (match, key) => {
            return params[key] !== undefined ? String(params[key]) : match;
        });
    }

    // ─────────── BOAT CONFIG ───────────

    /**
     * The boat on board, as the crew described her.
     * @returns {object|null}
     */
    boat() {
        return this._boat;
    }

    /** @param {object|null} [profile]  a checked profile (cleanBoat); advice follows at once */
    setBoat(profile = null) {
        this._boat = profile;
        this._polar = createPolar(profile?.polar?.vpp);
    }

    // ─────────── ACTIONS CONFIG ───────────

    /**
     * Get the full actions configuration.
     * @returns {object}
     */
    actions() {
        return this._actions;
    }

    /**
     * Get trim guide for a given point of sail.
     * @param {string} pointOfSail e.g. 'close_hauled'
     * @returns {object} Trim settings object
     */
    getTrim(pointOfSail) {
        return this._actions.trim?.[pointOfSail] || this._actions.trim?.beam_reach || {};
    }

    /**
     * Get headsail selection for a given wind strength.
     * @param {string} windStrength e.g. 'fresh'
     * @returns {object|null}
     */
    getSailSelection(windStrength) {
        const rules = this._actions.headsailSelection?.rules || [];
        return rules.find(r => r.windStrength === windStrength) || null;
    }

    // ─────────── POLARS ───────────

    /** @returns {boolean} true once the crew gave a polar for the boat */
    hasPolar() {
        return this._polar !== null;
    }

    /**
     * Boat speed from the boat's polar.
     * @param {number} tws True wind speed in knots
     * @param {number} twa True wind angle in degrees
     * @returns {number|null} knots, null without a polar
     */
    polar(tws, twa) {
        const speed = tws <= 0 && this._polar ? 0 : this._polar?.speed(tws, twa) ?? null;
        return speed === null ? null : Math.round(speed * 10) / 10;
    }

    // ─────────── WIND / POINT OF SAIL CLASSIFICATION ───────────

    /**
     * Classify wind strength from knots using actions config thresholds.
     * @param {number} windSpeed Wind speed in knots
     * @returns {string}
     */
    getWindStrength(windSpeed) {
        const thresholds = this._actions.windStrengthThresholds || {};
        for (const [category, range] of Object.entries(thresholds)) {
            if (windSpeed >= range.min && windSpeed < range.max) {
                return category;
            }
        }
        return 'moderate';
    }

    /**
     * Get point of sail from TWA using actions config ranges.
     * @param {number} twa True wind angle in degrees (0-180)
     * @returns {string}
     */
    getPointOfSail(twa) {
        const ranges = this._actions.pointOfSailRanges || {};
        for (const [name, range] of Object.entries(ranges)) {
            if (twa >= range.min && twa < range.max) {
                return name;
            }
        }
        if (twa >= 170) return 'dead_run';
        return 'beam_reach';
    }

    /**
     * Angles that gain most to windward and to leeward, from the polar.
     * @param {number} windSpeed  True wind speed in knots
     * @returns {{upwind: number, downwind: number}|null} whole degrees, null without a polar
     */
    getOptimalTWA(windSpeed) {
        const upwind = this._polar?.upwind(windSpeed);
        const downwind = this._polar?.downwind(windSpeed);
        return upwind && downwind ? { upwind: Math.round(upwind.twa), downwind: Math.round(downwind.twa) } : null;
    }

    /**
     * Map wind speed to wind range key .
     * @param {number} windSpeed
     * @returns {string}
     */
    getWindRange(windSpeed) {
        if (windSpeed < 10) return 'light';
        if (windSpeed < 20) return 'moderate';
        if (windSpeed < 30) return 'fresh';
        return 'heavy';
    }

    // ─────────── HELPERS ───────────

    /**
     * Get startup message based on personality.
     * @returns {string}
     */
    getStartupMessage() {
        const key = this.personality.replace(/\s+/g, '_');
        return this.t(`startup.${key}`) || this.t('startup.default');
    }

    /**
     * Get shutdown message based on personality.
     * @returns {string}
     */
    getShutdownMessage() {
        const key = this.personality.replace(/\s+/g, '_');
        return this.t(`shutdown.${key}`) || this.t('shutdown.default');
    }

    /**
     * Get translated trim description for a given trim key/value pair.
     * @param {string} control  e.g. 'mainsheet'
     * @param {string} value    e.g. 'tight'
     * @returns {string}        e.g. 'Écoute de GV : Bordé'
     */
    describeTrim(control, value) {
        const label = this.t(`sail.trim_labels.${control}`) || control;
        const desc = this.t(`sail.trim_values.${value}`) || value;
        return `${label} : ${desc}`;
    }

    /**
     * Reload configuration (e.g. after a language change).
     * @param {object} opts  { language, personality }
     */
    reload(opts = {}) {
        if (opts.language) this.language = opts.language;
        if (opts.personality) this.personality = opts.personality;
        this._load();
    }

    _debug(msg) {
        if (this.app && this.app.debug) {
            this.app.debug(msg);
        }
    }
}

module.exports = ConfigManager;
