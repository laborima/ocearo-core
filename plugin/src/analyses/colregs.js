/**
 * src/analyses/colregs.js
 *
 * What to say about a vessel on a collision course. Who gives way comes from
 * collision.cjs, the calculation shared with the ocearo-ui display; this
 * module adds what only a spoken watch needs, the action:
 *
 *   - rule 16/17: give-way acts early and substantially; stand-on keeps
 *     course and speed (17 a-i), may act when the other does not (17 a-ii),
 *     must act when collision cannot be avoided by her alone (17 b);
 *   - rule 19: in restricted visibility nobody stands on, and a vessel
 *     forward of the beam is never avoided by turning to port.
 *
 * Angles in degrees true, speeds in knots, positions as {x, y} metres east
 * and north of our boat.
 */
const collision = require('./collision.cjs');

const RAD = Math.PI / 180;
const NM = 1852;
const MS_PER_KN = NM / 3600;

/**
 * Our own category: under power as soon as the engine turns, even with sails
 * up (a motor-sailing yacht is a power-driven vessel), sailing otherwise for a
 * sailboat.
 * @param {{ navState?: string, engineRunning?: boolean, sailboat?: boolean }} own
 */
const ownCategory = ({ navState, engineRunning, sailboat = true }) => {
    const state = String(navState || '').toLowerCase();
    if (/motoring/.test(state) || engineRunning) return 'power';
    if (/sailing/.test(state)) return 'sail';
    return sailboat ? 'sail' : 'power';
};

/** A vessel in degrees and knots, as collision.cjs takes them; unknown stays unknown */
const toSI = (vessel) => ({
    ...vessel,
    course: Number.isFinite(vessel.course) ? vessel.course * RAD : null,
    speed: Number.isFinite(vessel.speed) ? vessel.speed * MS_PER_KN : null,
});

/** Situation key, kept for older consumers (LLM prompt, logbook) */
const SITUATIONS = {
    overtaken_by_target: 'being_overtaken', overtaking: 'overtaking',
    head_on: 'head_on', restricted_visibility: 'restricted_visibility',
};

/**
 * What to do about one target: the rule, our role and the action to say.
 *
 * @param {object} p
 * @param {object} p.own       { course, speed, category }, the course may be missing
 * @param {object} p.target    { x, y, course, speed, category }, likewise
 * @param {number|null} p.twd  true wind direction (from), degrees
 * @param {number} p.cpaNm     closest point of approach, NM
 * @param {number} p.tcpaMin   time to it, minutes
 * @param {number|null} p.visibilityNm  outside visibility, NM (rule 19 below 2 NM)
 * @param {number} [p.dangerCpaNm=0.25]
 * @returns {{ ownRole: string, rule: string, reason: string, situation: string, action: string }|null}
 *   action: give_way_starboard | give_way_astern | give_way_slow | stand_on |
 *           stand_on_ready | stand_on_act | head_on_starboard | restricted_visibility | unknown_caution;
 *   null when a motion is not known
 */
const advise = ({ own, target, twd, cpaNm, tcpaMin, visibilityNm = null, dangerCpaNm = 0.25 }) => {
    const encounter = collision.encounterOf(toSI(own), toSI(target));
    if (!encounter) return null;
    const role = collision.rightOfWay(encounter.own, encounter.target,
        Number.isFinite(twd) ? twd * RAD : null, Number.isFinite(visibilityNm) ? visibilityNm * NM : null);
    const { ownRole, reason } = role;
    let { rule } = role;

    let action;
    if (ownRole === 'both') {
        action = 'head_on_starboard';
    } else if (role.neverPort) {
        // Never to port: she may be keeping clear of us by turning to starboard
        if (role.slowDown) action = 'give_way_slow';
        else action = reason === 'restricted_visibility' ? 'restricted_visibility' : 'unknown_caution';
    } else if (ownRole === 'give-way') {
        // Rule 16 / 8: early and substantial. Crossing ahead of a vessel is to
        // be avoided (rule 15): pass astern of her — turn towards her stern.
        const bearing = collision.relativeBearing({ x: 0, y: 0 }, encounter.target, encounter.own.course) / RAD;
        if (rule === '13') action = 'give_way_starboard';
        else if (Math.abs(bearing) < 60) action = bearing > 0 ? 'give_way_starboard' : 'give_way_astern';
        else action = 'give_way_slow';
    } else if (cpaNm < dangerCpaNm / 2 && tcpaMin < 4) {
        // Rule 17: hold on, then act when the other does not, then act anyway
        action = 'stand_on_act';
        rule = '17b';
    } else if (cpaNm < dangerCpaNm && tcpaMin < 8) {
        action = 'stand_on_ready';
        rule = `${rule}, 17a-ii`;
    } else {
        action = 'stand_on';
    }
    return { ownRole, rule, reason, situation: SITUATIONS[reason] || 'crossing', action };
};

module.exports = {
    advise,
    isBeaconTest: collision.isBeaconTest,
    isDistressBeacon: collision.isDistressBeacon,
    ownCategory,
    targetCategory: collision.targetCategory,
};
