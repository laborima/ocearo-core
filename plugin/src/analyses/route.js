/**
 * Route Planning Analysis Module
 *
 * Intelligent route planning and navigation assistance.
 * Analyzes weather forecasts, vessel polar performance, and destination
 * to recommend optimal routing strategies.
 */

const { normaliseDestination, finiteOrNull } = require('../common');

class RoutePlanner {
    constructor(app, config, llm, cm) {
        this.app = app;
        this.config = config;
        this.llm = llm;
        this.cm = cm;
    }

    /**
     * Analyze route to destination
     * @param {object} vesselData Current vessel data
     * @param {object} weatherData Weather forecast data
     * @param {object} context Navigation context containing destination
     * @returns {object} Route planning analysis
     */
    async planRoute(vesselData, weatherData, context) {
        try {
            const destination = normaliseDestination(context?.destination);
            if (!destination) {
                return {
                    status: 'no_destination',
                    message: this.cm.t('route.no_destination'),
                    analysis: null
                };
            }

            const currentPosition = normaliseDestination(vesselData.position);
            if (!currentPosition) {
                return {
                    status: 'no_position',
                    message: this.cm.t('route.no_position'),
                    analysis: null
                };
            }

            const bearing = this._calculateBearing(currentPosition, destination);

            // Great-circle distance in nautical miles, ETA from current SOG in
            // knots (5 kn while the boat is not moving)
            const distanceNM = this._haversineDistanceNM(currentPosition, destination);
            const speedKts = vesselData.speed;
            const avgSpeed = speedKts > 1 ? speedKts : 5;
            const etaHours = distanceNM / avgSpeed;

            let expertAdvice = [];
            let llmAnalysis = null;

            if (this.config.sailing?.useLLMAnalysis !== false && this.llm.isConnected()) {
                llmAnalysis = await this.generateRouteAnalysis(vesselData, weatherData, destination, distanceNM, bearing, etaHours);
            }

            return {
                status: 'planned',
                destination,
                distanceNM: Math.round(distanceNM * 10) / 10,
                bearing: Math.round(bearing),
                etaHours: Math.round(etaHours * 10) / 10,
                expertAdvice,
                analysis: llmAnalysis,
                timestamp: new Date().toISOString()
            };
        } catch (error) {
            this.app.error(`Route planning failed: ${error.message}`);
            return this.getFallbackAnalysis();
        }
    }

    _haversineDistanceNM(pos1, pos2) {
        const toRad = x => x * Math.PI / 180;
        const R = 3440.065; // Radius of Earth in nautical miles
        const dLat = toRad(pos2.latitude - pos1.latitude);
        const dLon = toRad(pos2.longitude - pos1.longitude);
        const lat1 = toRad(pos1.latitude);
        const lat2 = toRad(pos2.latitude);

        const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                Math.sin(dLon/2) * Math.sin(dLon/2) * Math.cos(lat1) * Math.cos(lat2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
        return R * c;
    }

    _calculateBearing(pos1, pos2) {
        const toRad = x => x * Math.PI / 180;
        const toDeg = x => x * 180 / Math.PI;
        
        const lat1 = toRad(pos1.latitude);
        const lat2 = toRad(pos2.latitude);
        const dLon = toRad(pos2.longitude - pos1.longitude);

        const y = Math.sin(dLon) * Math.cos(lat2);
        const x = Math.cos(lat1) * Math.sin(lat2) -
                  Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
        const brng = toDeg(Math.atan2(y, x));
        return (brng + 360) % 360;
    }

    async generateRouteAnalysis(vesselData, weatherData, destination, distanceNM, bearing, etaHours) {
        try {
            const isFrench = this.cm.language === 'fr';
            
            let prompt = isFrench 
                ? `Planification de route IA. Destination à ${distanceNM.toFixed(1)} NM, cap ${Math.round(bearing)}°. ETA: ${etaHours.toFixed(1)}h. `
                : `AI Route Planning. Destination at ${distanceNM.toFixed(1)} NM, bearing ${Math.round(bearing)}°. ETA: ${etaHours.toFixed(1)}h. `;
                
            const windSpeed = finiteOrNull(weatherData?.current?.windSpeed) ?? finiteOrNull(vesselData.wind?.speed);
            const windDir = finiteOrNull(weatherData?.current?.windDirection) ?? finiteOrNull(vesselData.wind?.direction);
            
            if (windSpeed !== null) {
                prompt += isFrench ? `Vent: ${Math.round(windSpeed)} nds. ` : `Wind: ${Math.round(windSpeed)} kts. `;
            }
            if (windDir !== null) {
                prompt += isFrench ? `Vent du ${Math.round(windDir)}°. ` : `Wind from ${Math.round(windDir)}°. `;
            }
                               
            prompt += isFrench 
                ? `Fournis une stratégie de routage optimale, en tenant compte des polaires du navire, des dangers potentiels, et des allures recommandées.`
                : `Provide an optimal routing strategy, considering vessel polars, potential dangers, and recommended points of sail.`;

            const result = await this.llm.generateDualOutput(prompt, { temperature: 0.4 });
            return result;
        } catch (error) {
            this.app.debug('LLM route analysis failed:', error.message);
            return null;
        }
    }

    getFallbackAnalysis() {
        return {
            status: 'unknown',
            message: this.cm.t('general.analysis_failed'),
            distanceNM: null,
            bearing: null,
            etaHours: null,
            expertAdvice: [],
            analysis: null,
            timestamp: new Date().toISOString()
        };
    }
}

module.exports = RoutePlanner;
