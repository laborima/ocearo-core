/**
 * src/anchor/anchor-alarm.js
 *
 * Anchor drag alarm.
 * Subscribes to navigation.position, computes distance from the recorded
 * anchor drop point, and emits Signal K notifications when the vessel
 * drifts beyond the configured radius.
 *
 * Notification paths used:
 *   notifications.navigation.anchor.drag      — drag alarm (emergency)
 *   notifications.navigation.anchor.watch     — approaching limit (warn)
 *   notifications.navigation.anchor.positionLost — no GPS position, watch blind (alarm)
 *   notifications.navigation.anchor.modeChange — mode changed while anchored (warn)
 */

const { isPosition } = require('./anchor-state');

/** Earth radius in metres for Haversine */
const EARTH_RADIUS_M = 6371000;

/**
 * Swing track sampling.
 *
 * Positions arrive every 2 s; keeping them all would be ~1800 points per hour
 * for a track that is visually indistinguishable from a decimated one. We keep
 * a point only when the boat actually moved (TRACK_MIN_MOVE_M) or when enough
 * time elapsed (TRACK_MIN_INTERVAL_MS) so a boat lying still still leaves a
 * heartbeat. TRACK_MAX_POINTS bounds memory: at one point per 20 s that is
 * about 4 h of swing, which is what you want to see to judge a veering shift.
 */
const TRACK_MAX_POINTS = 720;
const TRACK_MIN_MOVE_M = 1.5;
const TRACK_MIN_INTERVAL_MS = 20000;

/**
 * A single GPS glitch must not wake the crew: the boat has to stay on the other
 * side of the limit for this many positions, or this long when they come slowly.
 */
const CONFIRM_SAMPLES = 3;
const CONFIRM_MS = 10000;

/** Without a position for this long, the drag alarm is blind and says so. */
const POSITION_LOST_MS = 60000;
const WATCHDOG_INTERVAL_MS = 5000;

const PATHS = {
    drag: 'notifications.navigation.anchor.drag',
    watch: 'notifications.navigation.anchor.watch',
    positionLost: 'notifications.navigation.anchor.positionLost',
    modeChange: 'notifications.navigation.anchor.modeChange'
};

class AnchorAlarm {
    /**
     * @param {object}      app         Signal K app object
     * @param {AnchorState} anchorState shared state machine
     * @param {string}      pluginId
     * @param {object}      [options]
     * @param {number}      [options.watchRadiusPercent]      early warning, % of the radius
     * @param {number}      [options.positionUpdateInterval]  position period, ms
     * @param {function}    [options.t]  (key, vars) => message in the crew's language
     */
    constructor(app, anchorState, pluginId, options = {}) {
        this.app = app;
        this.anchorState = anchorState;
        this.pluginId = pluginId;

        const percent = Number(options.watchRadiusPercent);
        this._watchRatio = percent > 0 && percent < 100 ? percent / 100 : 0.8;
        const interval = Number(options.positionUpdateInterval);
        this._period = interval >= 500 ? interval : 2000;
        this._t = options.t || (key => key);

        /** Last computed distance vessel → anchor (metres) */
        this.currentRadius = null;

        /** Whether a drag notification is currently active */
        this._dragActive = false;

        /** Whether a watch notification is currently active */
        this._watchActive = false;

        /** Whether the "no position" notification is currently active */
        this._positionLost = false;

        /** Positions in a row that contradict the current alarm state */
        this._contrary = { count: 0, since: 0 };

        this._lastPositionAt = 0;
        this._watchdog = null;
        this._pollOnly = false;

        /**
         * Bounded swing track: [{ latitude, longitude, t, r }] oldest first.
         * `r` is the distance to the anchor at that sample, so the client can
         * colour the track without recomputing the geodesics.
         */
        this._track = [];

        /** Unsubscribe function returned by the subscription manager */
        this._unsubscribe = null;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Lifecycle
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Start position monitoring. Does nothing when it already runs.
     */
    start() {
        if (this._watchdog) return;

        this._lastPositionAt = Date.now();
        this._watchdog = setInterval(() => this._checkPositionFeed(), WATCHDOG_INTERVAL_MS);
        this._watchdog.unref?.();

        const manager = this._findSubscriptionManager();
        this._pollOnly = !manager;
        if (!manager) {
            this.app.error('AnchorAlarm: no subscription manager found, reading the position periodically');
            return;
        }

        const subscription = {
            context: 'vessels.self',
            subscribe: [{ path: 'navigation.position', period: this._period }]
        };

        const unsubscribes = [];
        manager.subscribe(
            subscription,
            unsubscribes,
            err => { if (err) this.app.error(`AnchorAlarm subscription error: ${err.message || err}`); },
            delta => this._handlePositionDelta(delta)
        );

        this._unsubscribe = () => unsubscribes.forEach(fn => fn());

        this.app.debug('AnchorAlarm started');
    }

    /**
     * Stop monitoring and clear any active notifications.
     */
    stop() {
        clearInterval(this._watchdog);
        this._watchdog = null;
        this._contrary = { count: 0, since: 0 };
        if (this._unsubscribe) {
            try { this._unsubscribe(); } catch (e) { /* ignore */ }
            this._unsubscribe = null;
        }
        this._clearAllNotifications();
        this.app.debug('AnchorAlarm stopped');
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Position processing
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Runs beside the position subscription: a GPS that stops sending is the
     * one failure the subscription itself can never report.
     */
    _checkPositionFeed() {
        if (!this.anchorState.isMonitoring()) return;

        if (this._pollOnly) {
            const node = this.app.getSelfPath?.('navigation.position');
            const at = Date.parse(node?.timestamp);
            if (node?.value && !(Date.now() - at > POSITION_LOST_MS)) this._evaluate(node.value);
        }

        const silence = Date.now() - this._lastPositionAt;
        if (silence >= POSITION_LOST_MS && !this._positionLost) {
            this._positionLost = true;
            this._notify(PATHS.positionLost, {
                message: this._t('anchor.positionLost', { seconds: Math.round(silence / 1000) }),
                method: ['sound', 'visual'],
                state: 'alarm'
            });
        }
    }

    /**
     * Process an incoming position delta.
     * @param {object} delta
     */
    _handlePositionDelta(delta) {
        if (!delta || !Array.isArray(delta.updates)) return;
        if (!this.anchorState.isMonitoring()) return;

        for (const update of delta.updates) {
            if (!Array.isArray(update.values)) continue;
            for (const pv of update.values) {
                if (pv.path === 'navigation.position' && pv.value) {
                    this._evaluate(pv.value);
                }
            }
        }
    }

    /**
     * Evaluate current vessel position against the anchor position.
     * @param {{ latitude: number, longitude: number }} vesselPos
     */
    _evaluate(vesselPos) {
        const anchorPos = this.anchorState.position;
        // An invalid position says nothing about where the boat is: it neither
        // raises nor clears an alarm, and the watchdog sees it as silence
        if (!isPosition(anchorPos) || !isPosition(vesselPos)) return;

        const now = Date.now();
        this._lastPositionAt = now;
        if (this._positionLost) {
            this._positionLost = false;
            this._notify(PATHS.positionLost, null);
        }

        const distance = this._haversine(anchorPos, vesselPos);
        this.currentRadius = distance;
        this._recordTrackPoint(vesselPos, distance);

        const maxRadius = this.anchorState.maxRadius;
        const watchRadius = maxRadius * this._watchRatio;
        const outside = distance > maxRadius;

        if (outside === this._dragActive) {
            this._contrary = { count: 0, since: 0 };
        } else {
            if (this._contrary.count === 0) this._contrary.since = now;
            this._contrary.count += 1;
        }
        const confirmed = this._contrary.count >= CONFIRM_SAMPLES ||
            (this._contrary.count > 1 && now - this._contrary.since >= CONFIRM_MS);
        const dragging = confirmed ? outside : this._dragActive;
        if (confirmed) this._contrary = { count: 0, since: 0 };

        if (dragging) {
            this._emitDragAlarm(distance, maxRadius);
            this._clearWatchNotification();
        } else {
            this._clearDragAlarm();
            if (distance > watchRadius) this._emitWatchNotification(distance, maxRadius);
            else this._clearWatchNotification();
        }

        // Always publish current radius to SK data model
        this._publishCurrentRadius(distance);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Notification helpers
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Emit (or refresh) the drag alarm notification.
     * state = 'emergency' → cannot be silenced per Notifications API spec.
     */
    _emitDragAlarm(distance, maxRadius) {
        this._notify(PATHS.drag, {
            message: this._t('anchor.dragging', { distance: Math.round(distance), limit: Math.round(maxRadius) }),
            method: ['sound', 'visual'],
            state: 'emergency'
        });
        this._dragActive = true;
        this.app.debug(`Anchor drag alarm: ${Math.round(distance)}m > ${maxRadius}m`);
    }

    /**
     * Emit (or refresh) the watch notification (approaching limit).
     * state = 'warn' → can be silenced.
     */
    _emitWatchNotification(distance, maxRadius) {
        this._notify(PATHS.watch, {
            message: this._t('anchor.nearLimit', { distance: Math.round(distance), limit: Math.round(maxRadius) }),
            method: ['visual'],
            state: 'warn'
        });
        this._watchActive = true;
    }

    /**
     * Emit a warning when the mode changes away from 'anchored' while the
     * anchor is still deployed.
     * @param {string} newMode
     */
    emitModeChangeWarning(newMode) {
        this._notify(PATHS.modeChange, {
            message: this._t('anchor.stillDeployed'),
            method: ['visual'],
            state: 'warn'
        });
        this.app.debug(`Anchor mode-change warning emitted (new mode: ${newMode})`);
    }

    /**
     * Clear the drag alarm notification (set value to null).
     */
    _clearDragAlarm() {
        if (!this._dragActive) return;
        this._notify(PATHS.drag, null);
        this._dragActive = false;
    }

    _notify(path, value) {
        this.app.handleMessage(this.pluginId, { updates: [{ values: [{ path, value }] }] });
    }

    /** @returns {boolean} true while the drag alarm is on */
    isDragging() {
        return this._dragActive && this.anchorState.isMonitoring();
    }

    /**
     * Clear the watch notification.
     */
    _clearWatchNotification() {
        if (!this._watchActive) return;
        this._notify(PATHS.watch, null);
        this._watchActive = false;
    }

    /**
     * Clear all active anchor notifications (called on raise or stop).
     */
    _clearAllNotifications() {
        this._clearDragAlarm();
        this._clearWatchNotification();
        if (this._positionLost) this._notify(PATHS.positionLost, null);
        this._positionLost = false;
        this._notify(PATHS.modeChange, null);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // SK data model publishing
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Publish the current vessel-to-anchor distance on the SK data model.
     * @param {number} distanceMetres
     */
    _publishCurrentRadius(distanceMetres) {
        this.app.handleMessage(this.pluginId, {
            updates: [{
                values: [{
                    path: 'navigation.anchor.currentRadius',
                    value: distanceMetres
                }]
            }]
        });
    }

    /**
     * Publish the full anchor state to the SK data model.
     * Called after drop/raise/reposition operations.
     */
    publishAnchorData() {
        const values = [];
        const snap = this.anchorState.snapshot();

        if (snap.position) {
            values.push({ path: 'navigation.anchor.position', value: snap.position });
        }

        values.push({ path: 'navigation.anchor.maxRadius', value: snap.maxRadius });

        if (snap.rodeLength !== null) {
            values.push({ path: 'navigation.anchor.rodeLength', value: snap.rodeLength });
        }

        if (values.length > 0) {
            this.app.handleMessage(this.pluginId, {
                updates: [{ values }]
            });
        }
    }

    /**
     * Clear anchor SK paths when anchor is raised.
     */
    clearAnchorData() {
        this.app.handleMessage(this.pluginId, {
            updates: [{
                values: [
                    { path: 'navigation.anchor.position', value: null },
                    { path: 'navigation.anchor.maxRadius', value: null },
                    { path: 'navigation.anchor.currentRadius', value: null },
                    { path: 'navigation.anchor.rodeLength', value: null }
                ]
            }]
        });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Utilities
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Haversine distance between two lat/lon points (metres).
     * @param {{ latitude: number, longitude: number }} a
     * @param {{ latitude: number, longitude: number }} b
     * @returns {number}
     */
    _haversine(a, b) {
        const toRad = deg => deg * Math.PI / 180;
        const dLat = toRad(b.latitude - a.latitude);
        const dLon = toRad(b.longitude - a.longitude);
        const sinDLat = Math.sin(dLat / 2);
        const sinDLon = Math.sin(dLon / 2);
        const h = sinDLat * sinDLat +
            Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * sinDLon * sinDLon;
        return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
    }

    /**
     * Locate the subscription manager on the app object.
     * @returns {object|null}
     */
    _findSubscriptionManager() {
        if (this.app.subscriptionmanager) return this.app.subscriptionmanager;
        if (this.app.signalk?.subscriptionmanager) return this.app.signalk.subscriptionmanager;
        return null;
    }

    /**
     * Return the current computed radius (metres) or null.
     * @returns {number|null}
     */
    getCurrentRadius() {
        return this.currentRadius;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Swing track
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Append a position to the swing track, decimated in space and time.
     * @param {{latitude:number, longitude:number}} pos
     * @param {number} distance metres to the anchor at this sample
     */
    _recordTrackPoint(pos, distance) {
        if (!Number.isFinite(pos?.latitude) || !Number.isFinite(pos?.longitude)) return;

        const now = Date.now();
        const last = this._track[this._track.length - 1];

        if (last) {
            const moved = this._haversine(last, pos);
            const elapsed = now - last.t;
            if (moved < TRACK_MIN_MOVE_M && elapsed < TRACK_MIN_INTERVAL_MS) return;
        }

        this._track.push({
            latitude: pos.latitude,
            longitude: pos.longitude,
            t: now,
            r: Math.round(distance * 10) / 10
        });

        // Ring buffer without the cost of shift() on every sample: drop the
        // oldest quarter once full so the splice runs once per ~180 points.
        if (this._track.length > TRACK_MAX_POINTS) {
            this._track.splice(0, this._track.length - Math.floor(TRACK_MAX_POINTS * 0.75));
        }
    }

    /**
     * Return the recorded swing track, oldest first.
     * @param {number} [limit] keep only the most recent `limit` points
     * @returns {Array<{latitude:number, longitude:number, t:number, r:number}>}
     */
    getTrack(limit) {
        if (Number.isFinite(limit) && limit > 0 && limit < this._track.length) {
            return this._track.slice(-limit);
        }
        return this._track.slice();
    }

    /**
     * Drop the swing track. Called when the anchor is dropped or raised — a
     * track from the previous anchorage would otherwise be drawn around the
     * new one, several miles off, and so would its distance to the anchor.
     */
    clearTrack() {
        this._track = [];
        this.currentRadius = null;
    }
}

module.exports = AnchorAlarm;
