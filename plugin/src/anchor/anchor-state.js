/**
 * src/anchor/anchor-state.js
 *
 * Anchor state machine.
 * Manages the lifecycle: raised → dropping → dropped → raising → raised
 * Persists state to disk so it survives plugin restarts.
 */

const fs = require('fs');
const path = require('path');

const STATES = {
    RAISED: 'raised',
    DROPPING: 'dropping',
    DROPPED: 'dropped',
    RAISING: 'raising'
};

/**
 * Largest alarm radius, metres (the same as in the settings). Beyond it the boat
 * would be long gone before anything is said: 300 typed 3000 must not pass.
 */
const MAX_RADIUS_M = 500;

/** @returns {boolean} true for a position with usable coordinates */
const isPosition = (position) => Number.isFinite(position?.latitude) && Number.isFinite(position?.longitude);

class AnchorState {
    /**
     * @param {object} app  Signal K app object
     * @param {number} [defaultRadius]  alarm radius until the crew chooses one, metres
     */
    constructor(app, defaultRadius = 30) {
        this.app = app;
        this._defaultRadius = Number.isFinite(defaultRadius) && defaultRadius > 0 ? Math.min(defaultRadius, MAX_RADIUS_M) : 30;
        this._stateFilePath = path.join(app.getDataDirPath(), 'ocearo-anchor-state.json');
        this._state = {
            state: STATES.RAISED,
            position: null,       // { latitude, longitude } — anchor drop position
            maxRadius: this._defaultRadius, // metres — alarm radius
            radiusChosen: false,  // true once the crew set the radius themselves
            rodeLength: null,     // metres — chain/rope paid out
            anchorDepth: null,    // metres — water depth at drop point
            droppedAt: null,      // ISO timestamp
            raisedAt: null,       // ISO timestamp
            previous: null,       // placement before the last repositioning, to undo it
            depthAlerts: {}       // { warn, alarm }: depth alerts already given at this anchorage
        };
    }

    /**
     * Load persisted state from disk.
     */
    load() {
        try {
            if (fs.existsSync(this._stateFilePath)) {
                const raw = fs.readFileSync(this._stateFilePath, 'utf8');
                Object.assign(this._state, this._validated(JSON.parse(raw)));
                this.app.debug(`Anchor state loaded: ${this._state.state}`);
            }
        } catch (err) {
            this.app.error(`Could not load anchor state: ${err.message}`);
        }
    }

    /**
     * Only what can be trusted from a saved file: an unknown state, a radius
     * that is not a number or a position without coordinates would leave the
     * alarm silent.
     */
    _validated(saved) {
        const out = { ...(saved && typeof saved === 'object' ? saved : {}) };
        if (!Object.values(STATES).includes(out.state)) delete out.state;
        if (!isPosition(out.position)) out.position = null;
        if (!(Number.isFinite(out.maxRadius) && out.maxRadius > 0)) delete out.maxRadius;
        else out.maxRadius = Math.min(out.maxRadius, MAX_RADIUS_M);
        if (!isPosition(out.previous?.position)) out.previous = null;
        const deployed = out.state === STATES.DROPPED || out.state === STATES.DROPPING;
        if (!deployed && !out.radiusChosen) delete out.maxRadius;
        if (deployed && !out.position) {
            this.app.error('Saved anchor state has no position: the drag alarm is not armed');
            out.state = STATES.RAISED;
        }
        return out;
    }

    /**
     * Persist current state to disk.
     * Atomic write (temp file + rename) so a crash/power-loss mid-write never
     * corrupts the state file. State changes are infrequent, so a synchronous
     * write here is fine and keeps the existing call sites simple (no await).
     */
    save() {
        const tmp = `${this._stateFilePath}.tmp`;
        try {
            fs.writeFileSync(tmp, JSON.stringify(this._state, null, 2), 'utf8');
            fs.renameSync(tmp, this._stateFilePath);
        } catch (err) {
            this.app.error(`Could not save anchor state: ${err.message}`);
            try { fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
        }
    }

    /** @returns {string} current state name */
    get state() {
        return this._state.state;
    }

    /** @returns {object|null} anchor drop position */
    get position() {
        return this._state.position;
    }

    /** @returns {number} alarm radius in metres */
    get maxRadius() {
        return this._state.maxRadius;
    }

    /** @returns {number|null} rode length in metres */
    get rodeLength() {
        return this._state.rodeLength;
    }

    /** @returns {number|null} anchor depth in metres */
    get anchorDepth() {
        return this._state.anchorDepth;
    }

    /** @returns {string|null} ISO timestamp when anchor was dropped */
    get droppedAt() {
        return this._state.droppedAt;
    }

    /** @returns {object} depth alerts already given at this anchorage */
    get depthAlerts() {
        return this._state.depthAlerts || {};
    }

    /**
     * Remember the depth alerts given at this anchorage (reset by drop()).
     * @param {{ warn?: boolean, alarm?: boolean }} flags
     */
    setDepthAlerts(flags) {
        this._state.depthAlerts = { ...flags };
        this.save();
    }

    /** @returns {boolean} true when anchor is on the bottom */
    isDropped() {
        return this._state.state === STATES.DROPPED;
    }

    /** @returns {boolean} true when anchor monitoring should be active */
    isMonitoring() {
        return this._state.state === STATES.DROPPED || this._state.state === STATES.DROPPING;
    }

    /**
     * Transition to DROPPING — anchor is being lowered.
     * Records the vessel position at the moment of drop.
     * @param {object} position  { latitude, longitude }
     */
    drop(position) {
        this._state.state = STATES.DROPPING;
        this._state.position = position ? { ...position } : null;
        this._state.droppedAt = new Date().toISOString();
        this._state.raisedAt = null;
        this._state.depthAlerts = {};
        this._state.previous = null;
        this.save();
        this.app.debug('Anchor state → DROPPING');
    }

    /**
     * Confirm anchor is set on the bottom (called after drop completes).
     * @param {object} [position]  refined anchor position if known
     */
    confirmDropped(position) {
        this._state.state = STATES.DROPPED;
        if (position) {
            this._state.position = { ...position };
        }
        this.save();
        this.app.debug('Anchor state → DROPPED');
    }

    /**
     * Transition to RAISING — anchor is being retrieved.
     */
    raise() {
        this._state.state = STATES.RAISING;
        this.save();
        this.app.debug('Anchor state → RAISING');
    }

    /**
     * Confirm anchor is fully raised.
     */
    confirmRaised() {
        this._state.state = STATES.RAISED;
        this._state.raisedAt = new Date().toISOString();
        this._state.position = null;
        this._state.rodeLength = null;
        this._state.anchorDepth = null;
        this._state.previous = null;
        this.save();
        this.app.debug('Anchor state → RAISED');
    }

    /**
     * Update the alarm radius.
     * @param {number} radiusMetres
     */
    setRadius(radiusMetres) {
        this._state.maxRadius = radiusMetres;
        this._state.radiusChosen = true;
        this.save();
    }

    /**
     * Update rode length and anchor depth (used for position calculation).
     * @param {number} rodeLength  metres
     * @param {number} anchorDepth metres
     */
    setRode(rodeLength, anchorDepth) {
        this._state.rodeLength = rodeLength;
        this._state.anchorDepth = anchorDepth;
        this.save();
    }

    /**
     * Move the recorded anchor, keeping where it was so the crew can undo it.
     * @param {object} position  { latitude, longitude }
     * @param {number} rodeLength  metres
     * @param {number} anchorDepth metres
     */
    reposition(position, rodeLength, anchorDepth) {
        const { position: from, rodeLength: rode, anchorDepth: depth } = this._state;
        this._state.previous = { position: from, rodeLength: rode, anchorDepth: depth };
        Object.assign(this._state, { position: { ...position }, rodeLength, anchorDepth });
        this.save();
        this.app.debug('Anchor position updated');
    }

    /**
     * Put the anchor back where it was before the last repositioning.
     * @returns {boolean} false when there is nothing to undo
     */
    undoReposition() {
        if (!this.isMonitoring() || !this._state.previous) return false;
        Object.assign(this._state, this._state.previous, { previous: null });
        this.save();
        this.app.debug('Anchor repositioning undone');
        return true;
    }

    /** @returns {boolean} */
    get canUndo() {
        return this.isMonitoring() && !!this._state.previous;
    }

    /**
     * Return a plain snapshot of the full state.
     * @returns {object}
     */
    snapshot() {
        return { ...this._state };
    }
}

AnchorState.MAX_RADIUS_M = MAX_RADIUS_M;
AnchorState.STATES = STATES;
AnchorState.isPosition = isPosition;

module.exports = AnchorState;
