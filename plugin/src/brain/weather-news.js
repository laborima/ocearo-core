/**
 * Which weather is news: worth interrupting the crew for, or worth a line in
 * the logbook.
 */

/** Least time between two weather announcements, and between two weather log entries. */
const WEATHER_REPEAT_MS = 30 * 60 * 1000;

class WeatherNews {
    constructor() {
        // Weather the crew was last told about, and last logged
        this._announcedWeather = { assessment: null, at: 0 };
        this._loggedWeather = { signature: null, at: 0 };
    }

    /**
     * Check if weather analysis should be logged
     */
    isWorthLogging(analysis, now = Date.now()) {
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
    isWorthSaying(analysis, now = Date.now()) {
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
}

module.exports = WeatherNews;
