/**
 * Reports said or written: the startup report, the state of the system, and
 * the tank and battery levels they are made of.
 */

/** Tanks to be emptied: full is the problem, not empty. */
const WASTE_TANKS = ['wasteWater', 'blackWater'];

/**
 * Get tank levels from SignalK
 */
function getTankLevels(signalkProvider) {
    try {
        const tanks = {};
        
        // Common tank types to check
        const tankTypes = ['fuel', 'freshWater', 'wasteWater', 'blackWater', 'liveWell', 'ballast'];
        
        for (const tankType of tankTypes) {
            try {
                const tankData = signalkProvider._getSelfBranch(`tanks.${tankType}`);
                if (tankData && typeof tankData === 'object') {
                    for (const [tankId, data] of Object.entries(tankData)) {
                        if (Number.isFinite(data?.currentLevel)) {
                            const level = Math.round(data.currentLevel * 100);
                            const margin = WASTE_TANKS.includes(tankType) ? 100 - level : level;
                            const capacity = data.capacity || null;
                            tanks[`${tankType}_${tankId}`] = {
                                type: tankType,
                                level: level,
                                margin,
                                capacity: capacity,
                                status: margin < 20 ? 'low' : margin < 50 ? 'medium' : 'good'
                            };
                        }
                    }
                }
            } catch (error) {
                // Tank type not available, continue
            }
        }
        
        return tanks;
    } catch (error) {
        return {};
    }
}

/**
 * Get battery levels from SignalK
 */
async function getBatteryLevels(signalkProvider) {
    try {
        const batteries = {};
        
        // Get electrical data using the vessel data method
        const vesselData = await signalkProvider.getVesselData();
        const electrical = vesselData.electrical;
        
        if (electrical && electrical.batteries) {
            for (const [batteryId, batteryData] of Object.entries(electrical.batteries)) {
                if (batteryData) {
                    // Plain values from the provider (older shapes kept { value })
                    const v = (x) => (x && typeof x === 'object' && 'value' in x ? x.value : x);
                    const voltage = v(batteryData.voltage);
                    const current = v(batteryData.current);
                    const capacity = v(batteryData.capacity?.stateOfCharge);
                    
                    const known = (x, factor, scale) => (Number.isFinite(x) ? Math.round(x * factor) / scale : null);
                    if (Number.isFinite(voltage) || Number.isFinite(capacity)) {
                        batteries[batteryId] = {
                            voltage: known(voltage, 10, 10),
                            current: known(current, 10, 10),
                            capacity: known(capacity, 100, 1),
                            status: getBatteryStatus(voltage, capacity)
                        };
                    }
                }
            }
        }
        
        return batteries;
    } catch (error) {
        return {};
    }
}

/**
 * Determine battery status based on voltage and capacity
 */
function getBatteryStatus(voltage, capacity) {
    if (Number.isFinite(capacity)) {
        if (capacity < 0.2) return 'critical';
        if (capacity < 0.5) return 'low';
        if (capacity < 0.8) return 'medium';
        return 'good';
    }
    
    if (Number.isFinite(voltage)) {
        // Rough estimation for 12V system
        if (voltage < 11.8) return 'critical';
        if (voltage < 12.2) return 'low';
        if (voltage < 12.6) return 'medium';
        return 'good';
    }
    
    return 'unknown';
}

/**
 * Generate comprehensive startup report
 */
function generateStartupReport(analysisResults, config, cm) {
    const parts = [];
    const summary = [];
    
    if (analysisResults.weather && config.includeWeatherForecast !== false) {
        const weather = analysisResults.weather;
        if (weather.speech) {
            parts.push(typeof weather.speech === 'string' ? weather.speech : String(weather.speech || ''));
            const strength = weather.assessment?.windStrength;
            const strengthText = strength ? cm.t(`weather.strength.${strength}`) : null;
            summary.push(`${cm.t('reports.weather')}: ${strengthText && strengthText !== `weather.strength.${strength}` ? strengthText.toLowerCase() : (strength || 'ok')}`);
        }
    }
    
    if (analysisResults.tides && config.includeTides !== false) {
        const tides = analysisResults.tides;
        if (tides.next?.high || tides.next?.low) {
            const nextTide = tides.next.high && tides.next.low ? 
                (tides.next.high.time < tides.next.low.time ? tides.next.high : tides.next.low) :
                (tides.next.high || tides.next.low);
            
            const dateLocale = cm.t('meta.dateLocale') || 'en-US';
            const timeStr = nextTide.time.toLocaleTimeString(dateLocale, { hour: '2-digit', minute: '2-digit' });
            const heightStr = `${nextTide.height.toFixed(1)}m`;
            const typeStr = cm.t(`tides.${nextTide.type.toLowerCase()}`);

            parts.push(cm.t('tides.next', { type: typeStr, time: `${timeStr}, ${heightStr}` }));
            summary.push(`${cm.t('reports.tides')}: ${typeStr} ${timeStr}`);
        }
    }
    
    if (analysisResults.sailRecommendations && config.includeSailRecommendations !== false) {
        const sail = analysisResults.sailRecommendations;
        if (sail.adjustments && sail.adjustments.length > 0) {
            const highPri = sail.adjustments.filter(adj => adj.priority === 'high');
            if (highPri.length > 0) {
                parts.push(`${cm.t('reports.sail')}: ${highPri.map(adj => adj.action).join(', ')}`);
                summary.push(`${cm.t('reports.sail')}: ${cm.t('reports.recommendations_count', { count: highPri.length })}`);
            }
        }
    }
    
    if (analysisResults.tankLevels && config.includeTankLevels !== false) {
        const tanks = analysisResults.tankLevels;
        const criticalTanks = Object.entries(tanks).filter(([_, tank]) => tank.margin < 10);
        const lowTanks = Object.entries(tanks).filter(([_, tank]) => tank.status === 'low');
        
        if (criticalTanks.length > 0) {
            parts.push(`${cm.t('reports.tanks')}: ${criticalTanks.map(([id, tank]) => `${cm.t(`reports.tank_${tank.type}`)} ${tank.level}%`).join(', ')}`);
            summary.push(`${cm.t('reports.tanks')}: ${cm.t('reports.tanks_critical', { count: criticalTanks.length })}`);
        } else if (lowTanks.length > 0) {
            summary.push(`${cm.t('reports.tanks')}: ${cm.t('reports.tanks_low', { count: lowTanks.length })}`);
        } else if (Object.keys(tanks).length > 0) {
            summary.push(`${cm.t('reports.tanks')}: ${cm.t('reports.tanks_good')}`);
        }
    }
    
    if (analysisResults.batteryLevels && config.includeBatteryLevels !== false) {
        const batteries = analysisResults.batteryLevels;
        const lowBatteries = Object.entries(batteries).filter(([_, b]) => 
            b.status === 'low' || b.status === 'critical'
        );
        
        if (lowBatteries.length > 0) {
            const info = lowBatteries.map(([id, b]) => {
                const vals = [];
                if (b.capacity !== null) vals.push(`${b.capacity}%`);
                if (b.voltage !== null) vals.push(`${b.voltage}V`);
                return `${id} ${vals.join(' ')}`;
            }).join(', ');
            parts.push(`${cm.t('reports.batteries')}: ${info}`);
            summary.push(`${cm.t('reports.batteries')}: ${cm.t('reports.batteries_attention', { count: lowBatteries.length })}`);
        } else if (Object.keys(batteries).length > 0) {
            summary.push(`${cm.t('reports.batteries')}: ${cm.t('reports.batteries_good')}`);
        }
    }
    
    let confidence = 0.5;
    if (analysisResults.weather) confidence += 0.2;
    if (analysisResults.tides) confidence += 0.1;
    if (analysisResults.sailRecommendations) confidence += 0.1;
    if (Object.keys(analysisResults.tankLevels || {}).length > 0) confidence += 0.05;
    if (Object.keys(analysisResults.batteryLevels || {}).length > 0) confidence += 0.05;
    
    const baseMessage = cm.t('general.startup_complete');
    
    return {
        speech: parts.length > 0 ? `${baseMessage}. ${parts.join('. ')}` : baseMessage,
        summary: summary.length > 0 ? summary.join('; ') : baseMessage,
        confidence: Math.min(1.0, confidence)
    };
}

/**
 * Format status message for speech, including AIS and weather.
 */
function formatStatusMessage(status, cm) {
    const parts = [];
    
    const activeLabel = status.started ? cm.t('status.active') : cm.t('status.inactive');
    parts.push(`${cm.t('status.system')}: ${activeLabel}`);
    parts.push(`${cm.t('status.mode_label')}: ${cm.t(`mode.${status.mode}`)}`);
    
    if (status.alertsActive > 0) {
        parts.push(cm.t('status.alerts_count', { count: status.alertsActive }));
    }
    
    if (status.weather) {
        const bf = status.weather.beaufort;
        const trend = status.weather.trend;
        if (bf !== undefined) {
            const seaState = cm.t(`weather.sea_state.${status.weather.seaState}`) || status.weather.seaState;
            const trendStr = cm.t(`weather.trend.${trend}`) || trend || 'stable';
            parts.push(cm.t('status.weather_summary', { beaufort: bf, seaState, trend: trendStr }));
        }
        if (status.weather.squallRisk === 'high') {
            parts.push(cm.t('status.squall_risk_high'));
        }
    }
    
    if (status.ais && status.ais.totalInRange > 0) {
        parts.push(cm.t('status.ais_summary', {
            total: status.ais.totalInRange,
            danger: status.ais.dangerCount || 0
        }));
    }
    
    if (!status.llmConnected) {
        parts.push(cm.t('status.ai_offline'));
    }
    if (!status.logbookConnected) {
        parts.push(cm.t('status.logbook_offline'));
    }
    
    return parts.join('. ');
}

module.exports = { formatStatusMessage, generateStartupReport, getBatteryLevels, getBatteryStatus, getTankLevels };
