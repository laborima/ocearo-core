/**
 * What was said lately, so that the same advice is not repeated every cycle.
 */
class SpokenLog {
    /** @param {number} repeatMs  least time before the same message is said again */
    constructor(repeatMs) {
        this._repeatMs = repeatMs;
        this._said = new Map();       // key → { signature, at }
    }

    /**
     * Whether a message is worth saying, and remembers it if so: it changed for
     * this key, or was last said long enough ago.
     * @param {string} key       logical channel, e.g. 'sail.course'
     * @param {string} message   the message about to be spoken
     * @param {number} [repeatMs]
     */
    isNews(key, message, repeatMs = this._repeatMs) {
        const signature = String(message || '').toLowerCase().replace(/\s+/g, ' ').trim();
        if (!signature) return false;

        const now = Date.now();
        const last = this._said.get(key);
        if (last && last.signature === signature && now - last.at < repeatMs) return false;
        this._said.set(key, { signature, at: now });
        return true;
    }

    clear() {
        this._said.clear();
    }
}

module.exports = SpokenLog;
