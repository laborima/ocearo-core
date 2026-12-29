/**
 * src/anchor/anchor-plugin.js
 *
 * Implements the Signal K proposed Anchor API:
 *   POST /signalk/v2/api/vessels/self/navigation/anchor/drop
 *   POST /signalk/v2/api/vessels/self/navigation/anchor/radius   { value: number }
 *   POST /signalk/v2/api/vessels/self/navigation/anchor/reposition { rodeLength, anchorDepth, bearing?, preview? }
 *   POST /signalk/v2/api/vessels/self/navigation/anchor/reposition/undo
 *   POST /signalk/v2/api/vessels/self/navigation/anchor/raise
 *
 * Additional read endpoints:
 *   GET  /signalk/v2/api/vessels/self/navigation/anchor          — full state snapshot
 *   GET  /signalk/v2/api/vessels/self/navigation/anchor/status   — lightweight status
 *
 * Registered via plugin.registerWithRouter(router).
 * The router prefix is already /signalk/v2/api/plugins/ocearo-core so we
 * register under /anchor/* and expose the canonical paths as aliases via
 * app.registerPutHandler when available.
 */

const AnchorState = require('./anchor-state');
const AnchorAlarm = require('./anchor-alarm');

/** An older position is not used to place the anchor */
const POSITION_MAX_AGE_MS = 60000;

class AnchorPlugin {
    /**
     * @param {object} app       Signal K app object
     * @param {string} pluginId
     * @param {object} config    plugin configuration
     * @param {object} [cm]      ConfigManager, for messages in the crew's language
     */
    constructor(app, pluginId, config, cm) {
        this.app = app;
        this.pluginId = pluginId;
        this.config = config || {};

        const options = this.config.anchor || {};
        this.anchorState = new AnchorState(app, options.defaultRadius);
        this.anchorAlarm = new AnchorAlarm(app, this.anchorState, pluginId, {
            ...options,
            t: cm ? (key, vars) => cm.t(key, vars) : undefined
        });

        /** Callback invoked when mode should change (set by brain) */
        this._onModeChangeCb = null;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Lifecycle
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Start the anchor plugin — load persisted state and begin monitoring
     * if the anchor was already deployed when the plugin last stopped.
     */
    start() {
        this.anchorState.load();

        if (this.anchorState.isMonitoring()) {
            this.app.debug('Anchor was deployed at last shutdown — resuming monitoring');
            this.anchorAlarm.start();
            this.anchorAlarm.publishAnchorData();
        }

        this.app.debug('AnchorPlugin started');
    }

    /**
     * Stop monitoring and persist state.
     */
    stop() {
        this.anchorAlarm.stop();
        this.anchorState.save();
        this.app.debug('AnchorPlugin stopped');
    }

    /**
     * Register a callback that the brain uses to be notified of mode changes
     * triggered by anchor operations.
     * @param {function} cb  (newMode: string) => void
     */
    onModeChange(cb) {
        this._onModeChangeCb = cb;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Mode change integration
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Called by the brain when the operating mode changes.
     * If the anchor is deployed and the mode moves away from 'anchored',
     * we emit a warning but keep monitoring active.
     * @param {string} newMode
     */
    handleModeChange(newMode) {
        if (newMode === 'anchored') {
            // Switching into anchor mode — start alarm if anchor is deployed
            if (this.anchorState.isMonitoring()) {
                this.anchorAlarm.start();
                this.anchorAlarm.publishAnchorData();
            }
            return;
        }

        // Switching away from anchor mode
        if (this.anchorState.isDropped()) {
            this.anchorAlarm.emitModeChangeWarning(newMode);
            this.app.debug(`Mode changed to '${newMode}' but anchor still deployed — alarm stays active`);
            // Monitoring intentionally continues
        } else if (this.anchorState.state === AnchorState.STATES.RAISED) {
            // Anchor raised — clean stop
            this.anchorAlarm.stop();
        }
    }

    /**
     * Drop the anchor at the vessel's position, as the crew choosing the
     * "anchored" mode means, so the drag alarm is armed.
     * Does not notify the brain (the brain is the caller).
     * @returns {boolean} false when no position is known
     */
    dropHere() {
        const position = this._readPosition();
        if (!position) return false;
        this.anchorState.drop(position);
        this.anchorState.confirmDropped(position);
        this.anchorAlarm.clearTrack();
        this.anchorAlarm.start();
        this.anchorAlarm.publishAnchorData();
        this.app.debug(`Anchor dropped at ${position.latitude.toFixed(5)}, ${position.longitude.toFixed(5)} (anchored mode)`);
        return true;
    }

    /**
     * Raise the anchor when the crew leaves the "anchored" mode.
     * Does not notify the brain (the brain is the caller).
     */
    raiseHere() {
        this.anchorState.raise();
        this.anchorAlarm.stop();
        this.anchorAlarm.clearAnchorData();
        this.anchorAlarm.clearTrack();
        this.anchorState.confirmRaised();
        this.app.debug('Anchor raised (left anchored mode)');
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Router registration
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Register REST endpoints on the plugin router.
     * The router is already mounted at /signalk/v2/api/plugins/ocearo-core
     * so paths here are relative to that prefix.
     * @param {object} router  Express router
     */
    registerWithRouter(router, getSelf = () => this) {
        // Handlers run with `this` = the current AnchorPlugin, resolved per
        // request: Signal K registers routes while the asynchronous
        // plugin.start() is still running (before this object exists) and
        // never again after a restart from the admin UI.
        const route = (method, routePath, handler) => router[method](routePath, (req, res) => {
            const self = getSelf();
            if (!self) return res.status(503).json({ error: 'Anchor not initialized' });
            return handler.call(self, req, res);
        });

        // ── DROP ──────────────────────────────────────────────────────────────
        route('post', '/navigation/anchor/drop', async function (req, res) {
            try {
                if (!this.dropHere()) {
                    return res.status(422).json({
                        state: 'FAILED',
                        statusCode: 422,
                        message: 'No vessel position available — cannot record anchor drop point'
                    });
                }

                // Switch brain mode to 'anchored'
                this._triggerModeChange('anchored');

                res.json({
                    state: 'COMPLETED',
                    statusCode: 200,
                    position: this.anchorState.position,
                    anchorState: this.anchorState.snapshot()
                });
            } catch (err) {
                this.app.error(`Anchor drop error: ${err.message}`);
                res.status(500).json({ state: 'FAILED', statusCode: 500, message: err.message });
            }
        });

        // ── RADIUS ────────────────────────────────────────────────────────────
        route('post', '/navigation/anchor/radius', function (req, res) {
            const { value } = req.body;

            if (value === undefined || value === null) {
                return res.status(400).json({
                    state: 'FAILED',
                    statusCode: 400,
                    message: 'Body must contain { value: number } — radius in metres'
                });
            }

            const radius = parseFloat(value);
            if (!Number.isFinite(radius) || radius <= 0 || radius > AnchorState.MAX_RADIUS_M) {
                return res.status(400).json({
                    state: 'FAILED',
                    statusCode: 400,
                    message: `Radius must be between 1 and ${AnchorState.MAX_RADIUS_M} metres`
                });
            }

            this.anchorState.setRadius(radius);
            this.anchorAlarm.publishAnchorData();

            this.app.debug(`Anchor alarm radius set to ${radius}m`);

            res.json({
                state: 'COMPLETED',
                statusCode: 200,
                maxRadius: radius
            });
        });

        // ── REPOSITION ────────────────────────────────────────────────────────
        route('post', '/navigation/anchor/reposition', async function (req, res) {
            // bearing: direction of the anchor from the boat, degrees true, when
            // the crew gives it; preview: say where it would go, change nothing
            const { rodeLength, anchorDepth, bearing, preview } = req.body;

            if (rodeLength === undefined || anchorDepth === undefined) {
                return res.status(400).json({
                    state: 'FAILED',
                    statusCode: 400,
                    message: 'Body must contain { rodeLength: number, anchorDepth: number } — both in metres'
                });
            }

            const rode = parseFloat(rodeLength);
            const depth = parseFloat(anchorDepth);

            if (!Number.isFinite(rode) || rode <= 0 || !Number.isFinite(depth) || depth <= 0) {
                return res.status(400).json({
                    state: 'FAILED',
                    statusCode: 400,
                    message: 'rodeLength and anchorDepth must be positive numbers (metres)'
                });
            }

            const manual = bearing === undefined || bearing === null ? null : Number(bearing);
            if (manual !== null && !(manual >= 0 && manual <= 360)) {
                return res.status(400).json({
                    state: 'FAILED',
                    statusCode: 400,
                    message: 'bearing must be between 0 and 360 (degrees true)'
                });
            }

            try {
                const vesselPos = this._readPosition();
                if (!vesselPos) {
                    return res.status(422).json({
                        state: 'FAILED',
                        statusCode: 422,
                        message: 'No vessel position available — cannot place the anchor'
                    });
                }
                const wasMonitoring = this.anchorState.isMonitoring();
                const bearingRad = manual === null ? this._bearingToAnchor(vesselPos) : manual * Math.PI / 180;
                const anchorPos = this._calculateAnchorPosition(vesselPos, rode, depth, bearingRad);
                const placement = {
                    anchorPosition: anchorPos,
                    rodeLength: rode,
                    anchorDepth: depth,
                    // null: no direction known, the anchor is put under the boat
                    bearing: bearingRad === null ? null : (Math.round(bearingRad * 180 / Math.PI) % 360 + 360) % 360,
                    bearingSource: manual !== null ? 'manual' : bearingRad === null ? 'none' : 'auto'
                };

                if (preview === true) {
                    return res.json({ state: 'COMPLETED', statusCode: 200, preview: true, ...placement });
                }

                if (wasMonitoring) {
                    this.anchorState.reposition(anchorPos, rode, depth);
                } else {
                    this.anchorState.drop(anchorPos);
                    this.anchorAlarm.clearTrack();
                    this.anchorState.setRode(rode, depth);
                }
                this.anchorState.confirmDropped(anchorPos);
                this.anchorAlarm.start();
                this.anchorAlarm.publishAnchorData();
                if (!wasMonitoring) this._triggerModeChange('anchored');

                this.app.debug(`Anchor repositioned — rode ${rode}m, depth ${depth}m`);

                res.json({
                    state: 'COMPLETED',
                    statusCode: 200,
                    canUndo: this.anchorState.canUndo,
                    ...placement
                });
            } catch (err) {
                this.app.error(`Anchor reposition error: ${err.message}`);
                res.status(500).json({ state: 'FAILED', statusCode: 500, message: err.message });
            }
        });

        // ── UNDO REPOSITION ───────────────────────────────────────────────────
        route('post', '/navigation/anchor/reposition/undo', function (req, res) {
            if (!this.anchorState.undoReposition()) {
                return res.status(409).json({
                    state: 'FAILED',
                    statusCode: 409,
                    message: 'No anchor repositioning to undo'
                });
            }
            this.anchorAlarm.publishAnchorData();
            res.json({
                state: 'COMPLETED',
                statusCode: 200,
                anchorPosition: this.anchorState.position,
                rodeLength: this.anchorState.rodeLength,
                anchorDepth: this.anchorState.anchorDepth
            });
        });

        // ── RAISE ─────────────────────────────────────────────────────────────
        route('post', '/navigation/anchor/raise', function (req, res) {
            // Raised immediately (no windlass feedback in this implementation)
            this.raiseHere();

            // The brain turns this into 'motoring' when the engine runs
            this._triggerModeChange('sailing');

            res.json({
                state: 'COMPLETED',
                statusCode: 200,
                anchorState: this.anchorState.snapshot()
            });
        });

        // ── STATUS (GET) ──────────────────────────────────────────────────────
        route('get', '/navigation/anchor/status', function (req, res) {
            res.json({
                state: this.anchorState.state,
                position: this.anchorState.position,
                maxRadius: this.anchorState.maxRadius,
                currentRadius: this.anchorAlarm.getCurrentRadius(),
                rodeLength: this.anchorState.rodeLength,
                anchorDepth: this.anchorState.anchorDepth,
                canUndo: this.anchorState.canUndo,
                droppedAt: this.anchorState.droppedAt,
                dragging: this.anchorAlarm.isDragging()
            });
        });

        // ── SWING TRACK (GET) ─────────────────────────────────────────────────
        // Separate from the snapshot so the 3D view can poll the track at its
        // own cadence without re-reading the whole anchor state each time.
        route('get', '/navigation/anchor/track', function (req, res) {
            const limit = parseInt(req.query.limit, 10);
            res.json({
                anchor: this.anchorState.position,
                maxRadius: this.anchorState.maxRadius,
                track: this.anchorAlarm.getTrack(limit)
            });
        });

        // ── FULL SNAPSHOT (GET) ───────────────────────────────────────────────
        route('get', '/navigation/anchor', function (req, res) {
            res.json({
                ...this.anchorState.snapshot(),
                currentRadius: this.anchorAlarm.getCurrentRadius(),
                track: this.anchorAlarm.getTrack()
            });
        });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Helpers
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Read the current vessel position from the SK data model. A position that
     * is no longer updated is not where the boat is: it cannot place an anchor.
     * @returns {{latitude: number, longitude: number}|null}
     */
    _readPosition() {
        try {
            const node = this.app.getSelfPath('navigation.position');
            const pos = node?.value ?? node;
            if (!AnchorState.isPosition(pos)) return null;
            if (Date.now() - Date.parse(node.timestamp) > POSITION_MAX_AGE_MS) return null;
            return { latitude: pos.latitude, longitude: pos.longitude };
        } catch (err) {
            this.app.error(`Could not read vessel position: ${err.message}`);
            return null;
        }
    }

    /**
     * @param {string} path
     * @param {number} [maxAgeMs]  an older value is ignored: a dead compass
     *                             keeps its last heading while the boat swings
     */
    _readAngle(path, maxAgeMs = Infinity) {
        const node = this.app.getSelfPath(path);
        if (Date.now() - Date.parse(node?.timestamp) > maxAgeMs) return null;
        const value = node?.value ?? node;
        return Number.isFinite(value) ? value : null;
    }

    /**
     * Direction of the anchor seen from the boat, radians from true north.
     * At anchor the bow points to it, so the heading is the best answer. The
     * course over ground is only the GPS noise of a boat that swings: without
     * a heading, keep the direction of the anchor already recorded.
     * @returns {number|null}
     */
    _bearingToAnchor(vesselPos) {
        const headingTrue = this._readAngle('navigation.headingTrue', POSITION_MAX_AGE_MS);
        if (headingTrue !== null) return headingTrue;
        const headingMagnetic = this._readAngle('navigation.headingMagnetic', POSITION_MAX_AGE_MS);
        if (headingMagnetic !== null) {
            return headingMagnetic + (this._readAngle('navigation.magneticVariation') ?? 0);
        }
        const anchor = this.anchorState.isMonitoring() ? this.anchorState.position : null;
        if (!anchor) return null;
        const north = anchor.latitude - vesselPos.latitude;
        const east = (anchor.longitude - vesselPos.longitude) * Math.cos(vesselPos.latitude * Math.PI / 180);
        return north === 0 && east === 0 ? null : Math.atan2(east, north);
    }

    /**
     * Estimate anchor position from vessel position, rode length and depth.
     * Uses a simple catenary approximation: horizontal scope ≈ √(rode² - depth²).
     * Without a usable direction the vessel position is kept.
     *
     * @param {{ latitude, longitude }} vesselPos
     * @param {number} rode    metres
     * @param {number} depth   metres
     * @param {number|null} bearingRad  direction of the anchor, true
     * @returns {{ latitude, longitude }}
     */
    _calculateAnchorPosition(vesselPos, rode, depth, bearingRad) {
        const horizontalScope = Math.sqrt(Math.max(0, rode * rode - depth * depth));
        if (horizontalScope < 1) return vesselPos;
        if (bearingRad === null) return vesselPos;

        // Project vessel position forward by horizontalScope metres along bearing
        const R = 6371000;
        const lat1 = vesselPos.latitude * Math.PI / 180;
        const lon1 = vesselPos.longitude * Math.PI / 180;
        const d = horizontalScope / R;

        const lat2 = Math.asin(
            Math.sin(lat1) * Math.cos(d) +
            Math.cos(lat1) * Math.sin(d) * Math.cos(bearingRad)
        );
        const lon2 = lon1 + Math.atan2(
            Math.sin(bearingRad) * Math.sin(d) * Math.cos(lat1),
            Math.cos(d) - Math.sin(lat1) * Math.sin(lat2)
        );

        return {
            latitude: lat2 * 180 / Math.PI,
            longitude: lon2 * 180 / Math.PI
        };
    }

    /**
     * Notify the brain of a mode change triggered by anchor operations.
     * @param {string} mode
     */
    _triggerModeChange(mode) {
        if (typeof this._onModeChangeCb === 'function') {
            try {
                this._onModeChangeCb(mode);
            } catch (err) {
                this.app.error(`AnchorPlugin mode change callback error: ${err.message}`);
            }
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Public accessors (used by brain for status reporting)
    // ─────────────────────────────────────────────────────────────────────────

    /** @returns {string} current anchor state name */
    getState() {
        return this.anchorState.state;
    }

    /** @returns {boolean} */
    isDropped() {
        return this.anchorState.isDropped();
    }

    /** @returns {number|null} current vessel-to-anchor distance in metres */
    getCurrentRadius() {
        return this.anchorAlarm.getCurrentRadius();
    }
}

/**
 * Registers the anchor routes before any AnchorPlugin exists: each request
 * goes to the instance `getPlugin()` returns at that moment (503 if none).
 */
AnchorPlugin.registerRoutes = (router, getPlugin) => AnchorPlugin.prototype.registerWithRouter.call(null, router, getPlugin);

module.exports = AnchorPlugin;
