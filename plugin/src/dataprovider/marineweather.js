/**
 * Marine Weather Data Provider
 *
 * Two-layer weather data strategy:
 * 1. Current observations from SignalK sensor paths (environment.*)
 * 2. Forecasts from SignalK Weather API v2 (/signalk/v2/api/weather)
 *    served by @signalk/open-meteo-provider or similar plugin
 *
 * All values exposed in knots / degrees / celsius / hPa for internal use.
 */

const { trueWindFromApparent } = require('../common');

const MS_TO_KNOTS = 1.94384;
const RAD_TO_DEG = 180 / Math.PI;
const KELVIN_OFFSET = 273.15;
const PA_TO_HPA = 0.01;

class MarineWeatherDataProvider {
    constructor(app, config) {
        this.app = app;
        this.config = config;

        this.requestTimeout = (config.weatherProvider?.timeoutSeconds || 15) * 1000;
        this._serverUrl = null;

        // Forecast cache — the upstream forecast changes on an hourly scale, so we
        // avoid re-fetching on every analysis cycle (every 10–30 s). Keyed by rounded
        // position so small GPS jitter does not invalidate the cache.
        this._forecastCacheTtl = (config.weatherProvider?.cacheSeconds || 600) * 1000;
        this._forecastCache = null; // { key, data, ts }
        // Backoff after rate-limit / repeated failures, to stop hammering the API.
        this._backoffUntil = 0;
    }

    /**
     * Build a cache key from a position rounded to ~1 km.
     * @param {Object} position
     * @returns {string}
     */
    _cacheKey(position) {
        return `${position.latitude.toFixed(2)},${position.longitude.toFixed(2)}`;
    }

    /**
     * Start the provider.
     */
    start() {
        this._serverUrl = this._detectServerUrl();
        this.app.debug(`Marine weather provider started (server: ${this._serverUrl})`);
    }

    /**
     * Stop the provider.
     */
    stop() {
        this.app.debug('Marine weather provider stopped');
    }

    /**
     * Get weather data with caching.
     * Merges live sensor readings with forecast data from the Weather API.
     * @param {Object} position Vessel position {latitude, longitude}
     * @returns {Object} Weather data in internal format
     */
    async getWeatherData(position) {
        try {
            const current = this._readSensorData();
            const forecast = this._upcoming(await this._fetchForecast(position));

            const data = {
                current: this._mergeCurrent(current, forecast),
                forecast: this._buildForecastPeriods(forecast),
                source: current._hasSensors ? 'sensors+forecast' : 'forecast',
                timestamp: new Date().toISOString()
            };

            return data;
        } catch (error) {
            this.app.error(`Failed to fetch weather data: ${error.message}`);
            return this._fallbackData();
        }
    }

    /**
     * Read current observations from SignalK sensor paths.
     * @returns {Object} Sensor values in display units
     */
    _readSensorData() {
        let windSpeed = this._getSelfPath('environment.wind.speedTrue');
        let windDirection = this._getSelfPath('environment.wind.directionTrue');
        const windGust = this._getSelfPath('environment.wind.gust');
        const temperature = this._getSelfPath('environment.outside.temperature');
        const pressure = this._getSelfPath('environment.outside.pressure');
        const humidity = this._getSelfPath('environment.outside.relativeHumidity');

        // True wind is a derived value and is often absent — or stuck at 0 —
        // when the boat is stopped. In that case the masthead's apparent wind
        // IS the true wind (SOG≈0), so use the measured value instead of
        // reporting "wind 0 knots". Under way, the boat's speed is taken off.
        const windSpeedApparent = this._getSelfPath('environment.wind.speedApparent');
        const sog = this._getSelfPath('navigation.speedOverGround');
        const stopped = sog === null || sog < 0.5;
        if ((windSpeed === null || (windSpeed === 0 && windSpeedApparent > 0.5 && stopped)) &&
            windSpeedApparent !== null) {
            const wind = trueWindFromApparent(
                windSpeedApparent, this._getSelfPath('environment.wind.angleApparent'), sog
            );
            windSpeed = wind?.speed ?? null;
            if (windDirection === null) {
                const heading = this._getSelfPath('navigation.headingTrue');
                if (heading !== null && Number.isFinite(wind?.angle)) {
                    windDirection = ((heading + wind.angle) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
                }
            }
        }

        const hasSensors = windSpeed !== null || temperature !== null || pressure !== null;

        return {
            windSpeed: windSpeed !== null ? windSpeed * MS_TO_KNOTS : null,
            windDirection: windDirection !== null ? windDirection * RAD_TO_DEG : null,
            windGust: windGust !== null ? windGust * MS_TO_KNOTS : null,
            temperature: temperature !== null ? temperature - KELVIN_OFFSET : null,
            pressure: pressure !== null ? pressure * PA_TO_HPA : null,
            humidity: humidity !== null ? humidity * 100 : null,
            _hasSensors: hasSensors
        };
    }

    /**
     * Fetch hourly forecast from SignalK Weather API v2.
     * Endpoint served by @signalk/open-meteo-provider plugin.
     * @param {Object} position Vessel position
     * @returns {Array|null} Array of hourly forecast objects
     */
    async _fetchForecast(position) {
        // Number.isFinite, not truthiness: longitude 0 (Greenwich, the eastern
        // Channel) is a valid position
        if (!Number.isFinite(position?.latitude) || !Number.isFinite(position?.longitude)) {
            this.app.debug('No position available for weather forecast');
            return null;
        }

        const key = this._cacheKey(position);
        const now = Date.now();

        // Serve from cache while fresh.
        if (this._forecastCache && this._forecastCache.key === key &&
            now - this._forecastCache.ts < this._forecastCacheTtl) {
            return this._forecastCache.data;
        }

        // Respect an active backoff window (rate-limit / repeated failures):
        // return stale cache if we have one, otherwise null.
        if (now < this._backoffUntil) {
            return this._forecastCache?.data ?? null;
        }

        // Straight from the server's default weather provider: no HTTP, so
        // neither its security nor its self-signed certificate stands in the
        // way. Not through weatherApi.getForecasts(): it loses the position
        // (server 2.35) and answers for 0°N 0°E.
        const api = this.app.weatherApi;
        const provider = api?.weatherProviders?.get?.(api.defaultProviderId);
        if (typeof provider?.methods?.getForecasts === 'function') {
            try {
                const all = await this._withTimeout(provider.methods.getForecasts(position, 'point', { maxCount: 48 }));
                const raw = (all || []).filter(entry => entry.type === undefined || entry.type === 'point');
                if (raw.length > 0) {
                    const data = this._parseForecastResponse(raw);
                    this._forecastCache = { key, data, ts: Date.now() };
                    return data;
                }
            } catch (error) {
                this.app.debug(`Weather API (in-process) failed: ${error.message}`);
            }
        }

        if (!this._serverUrl) {
            this._serverUrl = this._detectServerUrl();
        }

        const url = `${this._serverUrl}/signalk/v2/api/weather/forecasts/point` +
            `?lat=${position.latitude}&lon=${position.longitude}&count=48`;

        // Up to 3 attempts with exponential backoff for transient network errors.
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), this.requestTimeout);

            try {
                const response = await fetch(url, { signal: controller.signal });
                clearTimeout(timeoutId);

                if (response.status === 429) {
                    // Rate-limited: honour Retry-After (seconds) or back off 60 s.
                    const retryAfter = parseInt(response.headers.get('retry-after'), 10);
                    const waitMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : 60_000;
                    this._backoffUntil = Date.now() + waitMs;
                    this.app.debug(`Weather API rate-limited; backing off ${Math.round(waitMs / 1000)}s`);
                    return this._forecastCache?.data ?? null;
                }

                if (!response.ok) {
                    if (response.status === 400 || response.status === 404) {
                        // No weather provider installed: ask again in 5 min,
                        // not on every analysis cycle
                        this.app.debug('Weather API not available on this server');
                        this._backoffUntil = Date.now() + 5 * 60_000;
                        return this._forecastCache?.data ?? null;
                    }
                    throw new Error(`Weather API HTTP ${response.status}`);
                }

                const raw = await response.json();
                const data = this._parseForecastResponse(raw);
                this._forecastCache = { key, data, ts: Date.now() };
                return data;
            } catch (error) {
                clearTimeout(timeoutId);
                const isTimeout = error.name === 'AbortError';
                this.app.debug(
                    `Weather API fetch failed (attempt ${attempt}/${maxAttempts}): ` +
                    (isTimeout ? 'timeout' : error.message)
                );

                if (attempt < maxAttempts) {
                    // Exponential backoff: 500 ms, 1000 ms…
                    await new Promise(r => setTimeout(r, 500 * 2 ** (attempt - 1)));
                    continue;
                }
                // Give up: short backoff and return stale cache if available.
                this._backoffUntil = Date.now() + 30_000;
                return this._forecastCache?.data ?? null;
            }
        }

        return this._forecastCache?.data ?? null;
    }

    /**
     * Parse the SignalK Weather API v2 response into hourly entries.
     * Response format matches @signalk/open-meteo-provider output.
     * @param {Object} raw Raw API response
     * @returns {Array} Parsed hourly entries
     */
    _parseForecastResponse(raw) {
        const entries = [];

        for (const v of Object.values(raw)) {
            const entry = {
                date: v.date || null,
                windSpeed: null,
                windDirection: null,
                windGust: null,
                waveHeight: null,
                temperature: null,
                pressure: null,
                humidity: null,
                clouds: null,
                description: v.description || null
            };

            if (v.wind) {
                if (v.wind.speedTrue !== undefined) {
                    entry.windSpeed = v.wind.speedTrue * MS_TO_KNOTS;
                }
                if (v.wind.directionTrue !== undefined) {
                    entry.windDirection = v.wind.directionTrue * RAD_TO_DEG;
                }
                if (v.wind.gust !== undefined) {
                    entry.windGust = v.wind.gust * MS_TO_KNOTS;
                }
            }

            if (v.outside) {
                if (v.outside.temperature !== undefined) {
                    entry.temperature = v.outside.temperature - KELVIN_OFFSET;
                }
                if (v.outside.pressure !== undefined) {
                    entry.pressure = v.outside.pressure * PA_TO_HPA;
                }
                if (v.outside.relativeHumidity !== undefined) {
                    entry.humidity = v.outside.relativeHumidity * 100;
                }
                if (v.outside.cloudCover !== undefined) {
                    entry.clouds = v.outside.cloudCover;
                } else if (v.outside.clouds !== undefined) {
                    entry.clouds = v.outside.clouds;
                }
            }

            if (v.water?.waves?.significantHeight !== undefined) {
                entry.waveHeight = v.water.waves.significantHeight;
            }

            entries.push(entry);
        }

        if (entries.every(e => Number.isFinite(Date.parse(e.date)))) {
            entries.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
        }
        return entries;
    }

    /**
     * The forecast from the current hour on: its first entry stands for "now"
     * when there is no sensor. Checked at every use, not once at download:
     * offshore, a cached forecast may be hours or days old.
     * @param {Array|null} entries Chronological hourly entries
     * @returns {Array|null} null when nothing is left of it
     */
    _upcoming(entries) {
        if (!entries || entries.some(e => !Number.isFinite(Date.parse(e.date)))) return entries;
        const hourAgo = Date.now() - 60 * 60 * 1000;
        const upcoming = entries.filter(e => Date.parse(e.date) >= hourAgo);
        return upcoming.length > 0 ? upcoming : null;
    }

    _withTimeout(promise) {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('timeout')), this.requestTimeout);
        });
        return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }

    /**
     * Merge sensor data with first forecast entry for current conditions.
     * Sensor values take priority over forecast values.
     * @param {Object} sensors Sensor readings
     * @param {Array|null} forecast Hourly forecast entries
     * @returns {Object} Merged current conditions
     */
    _mergeCurrent(sensors, forecast) {
        const fc = (forecast && forecast.length > 0) ? forecast[0] : {};

        return {
            windSpeed: sensors.windSpeed ?? fc.windSpeed ?? null,
            windDirection: sensors.windDirection ?? fc.windDirection ?? null,
            windGust: sensors.windGust ?? fc.windGust ?? null,
            temperature: sensors.temperature ?? fc.temperature ?? null,
            pressure: sensors.pressure ?? fc.pressure ?? null,
            humidity: sensors.humidity ?? fc.humidity ?? null,
            waveHeight: fc.waveHeight ?? null,
            waveDirection: null,
            wavePeriod: null,
            swellHeight: null,
            swellDirection: null,
            swellPeriod: null,
            description: fc.description ?? null
        };
    }

    /**
     * Build forecast period summaries (6h, 12h, 24h) from hourly data.
     * @param {Array|null} forecast Hourly entries
     * @returns {Object} Forecast periods with min/max values
     */
    _buildForecastPeriods(forecast) {
        if (!forecast || forecast.length === 0) {
            return { hours6: null, hours12: null, hours24: null };
        }

        return {
            hours6: this._summarisePeriod(forecast, 0, 6),
            hours12: this._summarisePeriod(forecast, 0, 12),
            hours24: this._summarisePeriod(forecast, 0, 24)
        };
    }

    /**
     * Summarise a forecast period by extracting min/max values.
     * @param {Array} entries All hourly entries
     * @param {number} start  Start index
     * @param {number} count  Number of hours
     * @returns {Object} Period summary
     */
    _summarisePeriod(entries, start, count) {
        const slice = entries.slice(start, start + count);
        if (slice.length === 0) {
            return null;
        }

        const nums = (key) => slice.map(e => e[key]).filter(v => v !== null && v !== undefined);

        const windSpeeds = nums('windSpeed');
        const waveHeights = nums('waveHeight');
        const gusts = nums('windGust');

        return {
            windSpeedMax: windSpeeds.length > 0 ? Math.max(...windSpeeds) : null,
            windSpeedMin: windSpeeds.length > 0 ? Math.min(...windSpeeds) : null,
            windGustMax: gusts.length > 0 ? Math.max(...gusts) : null,
            waveHeightMax: waveHeights.length > 0 ? Math.max(...waveHeights) : null,
            waveHeightMin: waveHeights.length > 0 ? Math.min(...waveHeights) : null
        };
    }

    /**
     * Return minimal fallback data when no source is available.
     * @returns {Object} Empty weather structure
     */
    _fallbackData() {
        return {
            current: {
                windSpeed: null, windDirection: null, windGust: null,
                temperature: null, pressure: null, humidity: null,
                waveHeight: null, waveDirection: null, wavePeriod: null,
                swellHeight: null, swellDirection: null, swellPeriod: null,
                description: null
            },
            forecast: { hours6: null, hours12: null, hours24: null },
            source: 'none',
            timestamp: new Date().toISOString()
        };
    }

    /**
     * Read a value from a SignalK self path.
     * @param {string} skPath
     * @returns {number|null}
     */
    _getSelfPath(skPath) {
        if (!this.app.getSelfPath) {
            return null;
        }
        try {
            const result = this.app.getSelfPath(skPath);
            if (result && typeof result === 'object' && result.value !== undefined) {
                return result.value;
            }
            return result ?? null;
        } catch (e) {
            return null;
        }
    }

    /**
     * Detect the local SignalK server URL for Weather API calls.
     * @returns {string}
     */
    _detectServerUrl() {
        if (this.app.config?.settings?.ssl) {
            const port = this.app.config.settings.sslport || 3443;
            return `https://127.0.0.1:${port}`;
        }
        if (this.app.config?.settings?.port) {
            return `http://127.0.0.1:${this.app.config.settings.port}`;
        }
        if (process.env.SIGNALK_SERVER_URL) {
            return process.env.SIGNALK_SERVER_URL;
        }
        return 'http://127.0.0.1:3000';
    }
}

module.exports = MarineWeatherDataProvider;
