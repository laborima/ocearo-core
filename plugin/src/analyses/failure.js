/**
 * Failure Prediction Analysis Module
 *
 * Proactively monitors vessel systems (engine, electrical, etc.)
 * to predict potential failures before they occur.
 *
 * Features:
 * - Battery health and discharge rate analysis
 * - Engine temperature and pressure trend monitoring
 * - Maintenance schedule tracking (based on engine hours)
 * - LLM-powered anomaly detection
 */

/** A problem that lasts is reported again after this long. */
const REMINDER_MS = 30 * 60 * 1000;

/** Volts above a threshold before its problem is over */
const VOLTAGE_HYSTERESIS = 0.2;

class FailurePredictor {
    constructor(app, config, llm, cm) {
        this.app = app;
        this.config = config;
        this.llm = llm;
        this.cm = cm;

        // Baselines and thresholds
        this.thresholds = {
            battery: {
                minVoltage: 11.8,
                rapidDischargeA: -15, // Amps
                criticalTimeToEmpty: 3600 * 4 // 4 hours in seconds
            },
            engine: {
                maxTemp: 368.15, // 95°C in Kelvin
                minOilPressure: 100000, // 1 bar in Pascals
                serviceInterval: 3600 * 100 // 100 hours in seconds
            }
        };

        // Batteries under a voltage threshold: id → 'low_voltage' | 'voltage_dropping'
        this._lowBatteries = new Map();

        // The problems last reported, so a lasting one is not reported every minute
        this._reported = { situation: '', at: 0 };
    }

    /**
     * Analyze systems for potential failures. `isNew` is true when the set of
     * problems changed, or every half hour while it stays the same.
     * @param {object} vesselData Current vessel data
     * @returns {object} Failure prediction analysis
     */
    async analyzeSystems(vesselData) {
        try {
            const issues = [];
            const warnings = [];

            this._checkElectricalSystems(vesselData, issues, warnings);
            this._checkPropulsionSystems(vesselData, issues, warnings);

            const hasRisks = issues.length > 0 || warnings.length > 0;
            
            const situation = [...issues, ...warnings].map(i => `${i.system}:${i.type}`).sort().join(',');
            const isNew = hasRisks && (situation !== this._reported.situation ||
                Date.now() - this._reported.at >= REMINDER_MS);
            if (isNew || !hasRisks) this._reported = { situation, at: Date.now() };

            return {
                status: hasRisks ? 'at_risk' : 'healthy',
                situation,
                isNew,
                issues,
                warnings,
                expertAdvice: hasRisks ? this._generateExpertAdvice(issues, warnings) : [],
                analysis: null,
                timestamp: new Date().toISOString()
            };
        } catch (error) {
            this.app.error(`Failure prediction analysis failed: ${error.message}`);
            return this.getFallbackAnalysis();
        }
    }

    /**
     * Probable cause and first action, written by the LLM. Slow: only for a
     * situation the crew has just been told about.
     * @returns {Promise<{speech: string, text: string}|null>}
     */
    async explain(vesselData, { issues, warnings }) {
        if (this.config.sailing?.useLLMAnalysis === false || !this.llm.isConnected()) return null;
        return this.generateFailureAnalysis(vesselData, issues, warnings);
    }

    _checkElectricalSystems(vesselData, issues, warnings) {
        if (!vesselData.electrical || !vesselData.electrical.batteries) return;

        for (const [id, battery] of Object.entries(vesselData.electrical.batteries)) {
            // Check voltage
            if (Number.isFinite(battery.voltage)) {
                // A fridge starting and stopping swings the voltage around the threshold
                const previous = this._lowBatteries.get(id);
                const { minVoltage } = this.thresholds.battery;
                if (battery.voltage < minVoltage + (previous === 'low_voltage' ? VOLTAGE_HYSTERESIS : 0)) {
                    this._lowBatteries.set(id, 'low_voltage');
                    issues.push({ system: `battery_${id}`, type: 'low_voltage', value: battery.voltage });
                } else if (battery.voltage >= minVoltage + 0.4 + (previous ? VOLTAGE_HYSTERESIS : 0)) {
                    this._lowBatteries.delete(id);
                } else {
                    this._lowBatteries.set(id, 'voltage_dropping');
                    warnings.push({ system: `battery_${id}`, type: 'voltage_dropping', value: battery.voltage });
                }
            }

            // Check discharge rate
            if (Number.isFinite(battery.current) && battery.current < this.thresholds.battery.rapidDischargeA) {
                warnings.push({ system: `battery_${id}`, type: 'rapid_discharge', value: battery.current });
            }

            // Check time to empty
            if (Number.isFinite(battery.capacity?.timeToEmpty) && battery.capacity.timeToEmpty < this.thresholds.battery.criticalTimeToEmpty) {
                issues.push({ system: `battery_${id}`, type: 'critical_time_to_empty', value: battery.capacity.timeToEmpty });
            }
        }
    }

    _checkPropulsionSystems(vesselData, issues, warnings) {
        if (!vesselData.propulsion) return;

        for (const [id, engine] of Object.entries(vesselData.propulsion)) {
            // Temperature check
            if (Number.isFinite(engine.temperature)) {
                if (engine.temperature > this.thresholds.engine.maxTemp) {
                    issues.push({ system: `engine_${id}`, type: 'overheating', value: engine.temperature });
                } else if (engine.temperature > this.thresholds.engine.maxTemp - 5) {
                    warnings.push({ system: `engine_${id}`, type: 'temp_rising', value: engine.temperature });
                }
            }

            // Oil pressure check: no pressure is normal with the engine stopped
            const running = Number(engine.revolutions) > 0 || ['started', 'running'].includes(engine.state);
            if (running && Number.isFinite(engine.oilPressure) && engine.oilPressure < this.thresholds.engine.minOilPressure) {
                issues.push({ system: `engine_${id}`, type: 'low_oil_pressure', value: engine.oilPressure });
            }

            // Service interval check
            if (Number.isFinite(engine.runTime)) {
                const hoursSinceService = (engine.runTime % this.thresholds.engine.serviceInterval) / 3600;
                if (hoursSinceService > 90) { // Warning 10 hours before service
                    warnings.push({ system: `engine_${id}`, type: 'service_due_soon', value: hoursSinceService });
                }
            }
        }
    }

    /** Spoken value in display units (Signal K is SI: K, Pa, s) */
    _displayValue(type, value) {
        if (!Number.isFinite(value)) return '?';
        switch (type) {
            case 'overheating':
            case 'temp_rising':
                return Math.round(value - 273.15);
            case 'low_oil_pressure':
                return (value / 100000).toFixed(1);
            case 'critical_time_to_empty':
                return (value / 3600).toFixed(1);
            case 'service_due_soon':
                return Math.round(value);
            default:
                return Math.round(value * 10) / 10;
        }
    }

    _adviceMessage(item, fallback) {
        const key = `failure.advice.${item.type}`;
        const system = String(item.system).replace(/^(battery|engine)_/, '');
        const text = this.cm.t(key, { system, value: this._displayValue(item.type, item.value) });
        return text && text !== key ? text : fallback;
    }

    _generateExpertAdvice(issues, warnings) {
        const advice = [];

        issues.forEach(issue => {
            advice.push({
                type: 'critical_failure_risk',
                priority: 'critical',
                message: this._adviceMessage(issue, `Critical issue detected on ${issue.system}: ${issue.type}`)
            });
        });

        warnings.forEach(warning => {
            advice.push({
                type: 'preventive_maintenance',
                priority: 'high',
                message: this._adviceMessage(warning, `Warning on ${warning.system}: ${warning.type}. Check system.`)
            });
        });

        return advice;
    }

    async generateFailureAnalysis(vesselData, issues, warnings) {
        try {
            const isFrench = this.cm.language === 'fr';
            
            let prompt = isFrench 
                ? `Analyse prédictive de pannes. Navire: Vitesse ${vesselData.speed || '?'} nds. `
                : `Predictive failure analysis. Vessel: Speed ${vesselData.speed || '?'} kts. `;
                
            prompt += isFrench ? `Problèmes critiques: ${JSON.stringify(issues)}. Avertissements: ${JSON.stringify(warnings)}. ` 
                               : `Critical issues: ${JSON.stringify(issues)}. Warnings: ${JSON.stringify(warnings)}. `;
                               
            prompt += isFrench ? `Identifie la cause probable de ces anomalies et donne une action immédiate à réaliser pour éviter la panne.`
                               : `Identify the probable cause of these anomalies and provide an immediate action to prevent failure.`;

            const result = await this.llm.generateDualOutput(prompt, { temperature: 0.3 });
            return result;
        } catch (error) {
            this.app.debug('LLM failure analysis failed:', error.message);
            return null;
        }
    }

    getFallbackAnalysis() {
        return {
            status: 'unknown',
            situation: '',
            isNew: false,
            issues: [],
            warnings: [],
            expertAdvice: [],
            analysis: null,
            timestamp: new Date().toISOString()
        };
    }
}

module.exports = FailurePredictor;
