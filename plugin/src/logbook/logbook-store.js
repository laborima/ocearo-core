/**
 * src/logbook/logbook-store.js
 *
 * Local JSON file-based logbook storage.
 * Used as fallback when the @meri-imperiumi/signalk-logbook plugin is absent.
 * Also used as the backing store when registered as a Signal K Resource Provider
 * for the custom 'logbooks' resource type.
 *
 * Storage layout:
 *   <dataDir>/ocearo-logbook/
 *     index.json          — { [uuid]: { datetime, title, category } }
 *     entries/
 *       <uuid>.json       — full logbook entry
 *
 * Fuel log entries are stored separately:
 *   <dataDir>/ocearo-logbook/fuel-log.json  — array of fuel refill records
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

class LogbookStore {
    /**
     * @param {object} app  Signal K app object
     */
    constructor(app) {
        this.app = app;
        this._baseDir = path.join(app.getDataDirPath(), 'ocearo-logbook');
        this._entriesDir = path.join(this._baseDir, 'entries');
        this._indexPath = path.join(this._baseDir, 'index.json');
        this._fuelLogPath = path.join(this._baseDir, 'fuel-log.json');
        this._index = {};
        // Writes to the shared files (index, fuel log), one after the other
        this._writes = Promise.resolve();
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Initialisation
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Ensure directories exist and load the index.
     */
    init() {
        try {
            if (!fs.existsSync(this._baseDir)) {
                fs.mkdirSync(this._baseDir, { recursive: true });
            }
            if (!fs.existsSync(this._entriesDir)) {
                fs.mkdirSync(this._entriesDir, { recursive: true });
            }
            this._loadIndex();
            this.app.debug(`LogbookStore initialised — ${Object.keys(this._index).length} entries`);
        } catch (err) {
            this.app.error(`LogbookStore init error: ${err.message}`);
            throw err;
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Resource Provider interface (listResources / getResource / setResource / deleteResource)
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * List logbook entries, optionally filtered by query params.
     * Supports: startDate, endDate, limit, category
     * @param {object} params  query parameters from the Resources API
     * @returns {Promise<object>}  map of uuid → entry summary
     */
    listResources(params) {
        return new Promise((resolve, reject) => {
            try {
                const { startDate, endDate, limit, category } = params || {};
                let entries = Object.entries(this._index);

                if (startDate) {
                    entries = entries.filter(([, meta]) => meta.datetime >= startDate);
                }
                if (endDate) {
                    // A day without a time includes the whole day
                    const until = /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? `${endDate}T23:59:59.999Z` : endDate;
                    entries = entries.filter(([, meta]) => meta.datetime <= until);
                }
                if (category) {
                    entries = entries.filter(([, meta]) => meta.category === category);
                }

                // Sort descending by datetime
                entries.sort((a, b) => String(b[1].datetime).localeCompare(String(a[1].datetime)));

                if (limit) {
                    entries = entries.slice(0, parseInt(limit, 10));
                }

                resolve(Object.fromEntries(entries));
            } catch (err) {
                reject(new Error(`LogbookStore.listResources failed: ${err.message}`));
            }
        });
    }

    /**
     * Retrieve a single logbook entry by UUID.
     * @param {string} id   UUID
     * @param {string} [property]  optional sub-property path
     * @returns {Promise<object>}
     */
    async getResource(id, property) {
        let entry;
        try {
            entry = JSON.parse(await fsp.readFile(this._entryPath(id), 'utf8'));
        } catch (err) {
            if (err.code === 'ENOENT') throw new Error(`Logbook entry not found: ${id}`, { cause: err });
            throw new Error(`LogbookStore.getResource failed: ${err.message}`, { cause: err });
        }
        if (!property) return entry;
        return property.split('.').reduce(
            (value, part) => (value && typeof value === 'object' ? value[part] : undefined),
            entry
        );
    }

    /** File of an entry. Ids come from the API: nothing but a plain name is let through. */
    _entryPath(id) {
        if (!/^[\w-]+$/.test(String(id))) throw new Error('Invalid logbook entry id');
        return path.join(this._entriesDir, `${id}.json`);
    }

    /**
     * Create or update a logbook entry.
     * @param {string} id     UUID (generated by caller for POST, provided for PUT)
     * @param {object} value  entry data
     * @returns {Promise<void>}
     */
    async setResource(id, value) {
        try {
            const entry = {
                ...value,
                id,
                updatedAt: new Date().toISOString()
            };

            // One format for all, so that entries sort and filter by date
            const date = new Date(entry.datetime ?? NaN);
            entry.datetime = Number.isNaN(date.getTime()) ? entry.updatedAt : date.toISOString();

            // Write full entry (atomic, non-blocking)
            await this._atomicWrite(this._entryPath(id), JSON.stringify(entry, null, 2));

            // Update index
            this._index[id] = this._indexEntry(entry);
            await this._saveIndex();
        } catch (err) {
            throw new Error(`LogbookStore.setResource failed: ${err.message}`, { cause: err });
        }
    }

    /**
     * Delete a logbook entry by UUID.
     * @param {string} id
     * @returns {Promise<void>}
     */
    async deleteResource(id) {
        try {
            await fsp.unlink(this._entryPath(id)).catch(err => {
                if (err.code !== 'ENOENT') throw err;
            });
            delete this._index[id];
            await this._saveIndex();
        } catch (err) {
            throw new Error(`LogbookStore.deleteResource failed: ${err.message}`, { cause: err });
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Convenience helpers (used by LogbookManager)
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Generate a new UUID v4.
     * @returns {string}
     */
    generateId() {
        return crypto.randomUUID ? crypto.randomUUID() : _uuidFallback();
    }

    /**
     * Add a new entry, or update the stored one that has its id.
     * @param {object} entry
     * @returns {Promise<string>}  its UUID
     */
    async addEntry(entry) {
        const known = typeof entry.id === 'string' && Object.hasOwn(this._index, entry.id);
        const id = known ? entry.id : this.generateId();
        await this.setResource(id, known ? { ...await this.getResource(id), ...entry } : entry);
        return id;
    }

    /**
     * Return all entries as an array, sorted descending by datetime.
     * @param {object} [params]
     * @returns {Promise<Array>}
     */
    async getAllEntries(params) {
        const map = await this.listResources(params);
        const ids = Object.keys(map);
        const entries = [];
        for (const id of ids) {
            try {
                const entry = await this.getResource(id);
                entries.push(entry);
            } catch (e) {
                this.app.error(`LogbookStore: could not read entry ${id}: ${e.message}`);
            }
        }
        return entries;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Fuel log (separate from logbook entries)
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Append a fuel refill record.
     * @param {object} record  { liters, cost, additive, engineHours, ... }
     * @returns {Promise<string>}  record id
     */
    addFuelEntry(record) {
        const id = this.generateId();
        return this._oneByOne(async () => {
            const entries = this._loadFuelLog();
            entries.push({
                ...record,
                id,
                datetime: record.datetime || new Date().toISOString()
            });
            await this._atomicWrite(this._fuelLogPath, JSON.stringify(entries, null, 2));
            return id;
        });
    }

    /**
     * Return all fuel log entries.
     * @returns {Promise<Array>}
     */
    async getFuelEntries() {
        return this._loadFuelLog();
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Private helpers
    // ─────────────────────────────────────────────────────────────────────────

    /** Run a write after the ones already asked for; a failure stays its own. */
    _oneByOne(write) {
        const result = this._writes.then(write);
        this._writes = result.catch(() => {});
        return result;
    }

    _indexEntry(entry) {
        const title = entry.title || (typeof entry.text === 'string' && entry.text.substring(0, 60));
        return {
            datetime: entry.datetime,
            title: title || 'Logbook entry',
            category: entry.category || 'navigation'
        };
    }

    _loadIndex() {
        try {
            if (fs.existsSync(this._indexPath)) {
                const index = JSON.parse(fs.readFileSync(this._indexPath, 'utf8'));
                if (index && typeof index === 'object' && !Array.isArray(index)) {
                    this._index = index;
                    return;
                }
            }
        } catch (err) {
            this.app.error(`LogbookStore: index unreadable, rebuilding it: ${err.message}`);
        }
        this._rebuildIndex();
    }

    /** The entries are the logbook; the index only lists them. */
    _rebuildIndex() {
        this._index = {};
        for (const file of fs.readdirSync(this._entriesDir)) {
            if (!file.endsWith('.json')) continue;
            try {
                const entry = JSON.parse(fs.readFileSync(path.join(this._entriesDir, file), 'utf8'));
                this._index[path.basename(file, '.json')] = this._indexEntry(entry);
            } catch (err) {
                this.app.error(`LogbookStore: skipped unreadable entry ${file}: ${err.message}`);
            }
        }
        if (Object.keys(this._index).length > 0) this._saveIndex();
    }

    /**
     * Atomic, non-blocking write: write to a temp file then rename over the target.
     * rename() is atomic on the same filesystem, so a crash mid-write never leaves a
     * truncated/corrupt JSON file — the previous version stays intact.
     * @param {string} filePath
     * @param {string} data
     */
    async _atomicWrite(filePath, data) {
        const tmp = `${filePath}.${process.pid}.tmp`;
        await fsp.writeFile(tmp, data, 'utf8');
        await fsp.rename(tmp, filePath);
    }

    async _saveIndex() {
        try {
            await this._oneByOne(() => this._atomicWrite(this._indexPath, JSON.stringify(this._index, null, 2)));
        } catch (err) {
            this.app.error(`LogbookStore: could not save index: ${err.message}`);
        }
    }

    _loadFuelLog() {
        if (!fs.existsSync(this._fuelLogPath)) return [];
        try {
            const entries = JSON.parse(fs.readFileSync(this._fuelLogPath, 'utf8'));
            if (Array.isArray(entries)) return entries;
            throw new Error('not a list');
        } catch (err) {
            // Set aside, not overwritten by the next refill
            const kept = `${this._fuelLogPath}.unreadable-${Date.now()}`;
            fs.renameSync(this._fuelLogPath, kept);
            this.app.error(`LogbookStore: fuel log unreadable (${err.message}), kept as ${kept}`);
            return [];
        }
    }
}

/**
 * UUID v4 fallback for Node < 14.17
 * @returns {string}
 */
function _uuidFallback() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

module.exports = LogbookStore;
