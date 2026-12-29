/**
 * What the logbook keeps of an analysis result.
 */

/**
 * Extract recommendations from analysis result
 */
function extractRecommendations(result) {
    const recommendations = [];
    
    if (result.recommended?.recommendation?.message) {
        recommendations.push(result.recommended.recommendation.message);
    }
    
    if (result.adjustments) {
        recommendations.push(...result.adjustments
            .filter(adj => adj.priority === 'high' || adj.priority === 'critical')
            .map(adj => adj.action)
        );
    }
    
    if (result.assessment?.alerts) {
        recommendations.push(...result.assessment.alerts
            .map(alert => alert.recommendation)
            .filter(Boolean)
        );
    }
    
    return recommendations.length > 0 ? recommendations : undefined;
}

/**
 * Extract metrics from analysis result
 */
function extractMetrics(result) {
    const metrics = {};
    
    if (result.assessment) {
        if (result.assessment.windStrength) {
            metrics.windStrength = result.assessment.windStrength;
        }
        if (result.assessment.seaState) {
            metrics.seaState = result.assessment.seaState;
        }
        if (result.assessment.visibility) {
            metrics.visibility = result.assessment.visibility;
        }
    }
    
    if (result.recommended?.efficiency) {
        metrics.efficiency = result.recommended.efficiency;
    }
    
    if (result.performance) {
        Object.assign(metrics, result.performance);
    }
    
    return Object.keys(metrics).length > 0 ? metrics : undefined;
}

/**
 * Calculate confidence score for analysis
 */
function calculateConfidence(result, llmConnected) {
    let confidence = 0.5; // Base confidence
    
    // Higher confidence for analyses with multiple data points
    if (result.assessment) confidence += 0.2;
    if (result.recommended) confidence += 0.2;
    if (result.adjustments && result.adjustments.length > 0) confidence += 0.1;
    
    // Lower confidence if LLM service issues
    if (!llmConnected) confidence -= 0.3;
    
    return Math.max(0.1, Math.min(1.0, confidence));
}

/**
 * @param {object} result        result of any analyser
 * @param {boolean} llmConnected
 */
function entryOf(result, llmConnected) {
    const analysisData = {
        summary: result.analysis?.text || result.text || result.analysis?.speech || result.speech || result.summary || 'Analysis completed',
        confidence: result.confidence || calculateConfidence(result, llmConnected),
        recommendations: extractRecommendations(result),
        metrics: extractMetrics(result),
        timestamp: new Date().toISOString()
    };

    // Add analysis-specific metadata
    if (result.assessment) {
        analysisData.assessment = result.assessment;
    }
    if (result.recommended) {
        analysisData.recommended = result.recommended;
    }
    if (result.adjustments) {
        analysisData.adjustments = result.adjustments;
    }
    if (result.manual) {
        analysisData.manual = true;
        analysisData.requestType = result.requestType;
    }
    return analysisData;
}

module.exports = { calculateConfidence, entryOf, extractMetrics, extractRecommendations };
