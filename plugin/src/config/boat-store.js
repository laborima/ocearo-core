/**
 * The boat's profile, entered once by the crew on a display and kept on the
 * server: the voice and every screen read the same one.
 */

const fs = require('fs');
const path = require('path');
const { cleanBoat } = require('../common/boat.cjs');

class BoatStore {
    constructor(app) {
        this.app = app;
        this._file = path.join(app.getDataDirPath(), 'ocearo-boat.json');
        this._boat = null;
    }

    /** @returns {object|null} the saved profile, null when there is none or it cannot be trusted */
    load() {
        this._boat = null;
        try {
            if (fs.existsSync(this._file)) {
                const { boat, errors } = cleanBoat(JSON.parse(fs.readFileSync(this._file, 'utf8')));
                if (!boat) this.app.error(`Saved boat profile ignored, to correct: ${errors.join(', ')}`);
                this._boat = boat;
            }
        } catch (error) {
            this.app.error(`Could not read the boat profile: ${error.message}`);
        }
        return this._boat;
    }

    get boat() {
        return this._boat;
    }

    /**
     * Check and keep a profile. Written aside then renamed: a power cut never
     * leaves half a file.
     * @returns {{boat: object|null, errors: string[]}} nothing is kept while there are errors
     * @throws when the disk refuses it
     */
    save(raw) {
        const result = cleanBoat(raw);
        if (!result.boat) return result;
        const aside = `${this._file}.tmp`;
        fs.writeFileSync(aside, JSON.stringify(result.boat), 'utf8');
        fs.renameSync(aside, this._file);
        this._boat = result.boat;
        return result;
    }
}

module.exports = BoatStore;
