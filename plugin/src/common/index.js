/**
 * Common Utilities and Shared Functions
 *
 * Text utilities, unit conversions, Signal K path constants and
 * destination handling.
 */

// ---------------- TEXT UTILS ----------------
const textUtils = {
  /**
   * Clean text for TTS output — langue-aware.
   * En français: unités en toutes lettres, décimales avec virgule.
   * @param {string} text
   * @param {string} lang 'fr' | 'en'
   */
  cleanForTTS: (text = '', lang = 'en') => {
    const isFr = String(lang || 'en').toLowerCase().startsWith('fr');
    try {
      let s = String(text)
        .replace(/[<>*_#`|~]/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\s*&\s*/g, isFr ? ' et ' : ' and ')
        .trim();

      if (isFr) {
        s = s
          // Unités composées d'abord (contiennent des lettres que les règles simples pourraient manger)
          .replace(/(\d+)[.,](\d+)\s*km\s*\/\s*h\b/gi, (_, a, b) => `${a} virgule ${b} kilomètres par heure`)
          .replace(/(\d+)\s*km\s*\/\s*h\b/gi, (_, a) => `${a} kilomètres par heure`)
          .replace(/(\d+)[.,](\d+)\s*m\s*\/\s*s\b/gi, (_, a, b) => `${a} virgule ${b} mètres par seconde`)
          .replace(/(\d+)\s*m\s*\/\s*s\b/gi, (_, a) => `${a} mètres par seconde`)
          // Milles nautiques : "nm"/"NM" (insensible à la casse) et "MN"/"M" (majuscule, le "mn" minuscule = minutes)
          .replace(/(\d+)[.,](\d+)\s*nm\b/gi, (_, a, b) => `${a} virgule ${b} milles nautiques`)
          .replace(/(\d+)\s*nm\b/gi, (_, a) => `${a} milles nautiques`)
          // NB: \b ne voit pas les accents comme des lettres ("5 Mètres" matcherait "5 M") —
          // le lookahead (?![À-ÿ]) est requis sur toutes les unités d'une lettre.
          .replace(/(\d+)[.,](\d+)\s*M[Nm]?\b(?![À-ÿ])/g, (_, a, b) => `${a} virgule ${b} milles nautiques`)
          .replace(/(\d+)\s*M[Nm]?\b(?![À-ÿ])/g, (_, a) => `${a} milles nautiques`)
          // Vitesse : nœuds sous toutes les graphies/abréviations (kt, kts, kn, nds, knots, nœuds)
          .replace(/(\d+)[.,](\d+)\s*(?:kts?|kn|nds?|knots?|n(?:œ|oe)uds?)\b/gi, (_, a, b) => `${a} virgule ${b} nœuds`)
          .replace(/(\d+)\s*(?:kts?|kn|nds?|knots?|n(?:œ|oe)uds?)\b/gi, (_, a) => `${a} nœuds`)
          // Pression
          .replace(/(\d+)[.,](\d+)\s*(?:hpa|mbar)\b/gi, (_, a, b) => `${a} virgule ${b} hectopascals`)
          .replace(/(\d+)\s*(?:hpa|mbar)\b/gi, (_, a) => `${a} hectopascals`)
          // Température (le ° est requis pour éviter de capturer un "c"/"f" isolé)
          .replace(/(\d+)[.,](\d+)\s*°\s*c\b/gi, (_, a, b) => `${a} virgule ${b} degrés Celsius`)
          .replace(/(\d+)\s*°\s*c\b/gi, (_, a) => `${a} degrés Celsius`)
          .replace(/(\d+)\s*°\s*f\b/gi, (_, a) => `${a} degrés Fahrenheit`)
          // Distance/longueur en mètres (lookahead pour ne pas manger min, mph, mètres…)
          .replace(/(\d+)[.,](\d+)\s*m\b(?![a-zà-ÿ²°])/gi, (_, a, b) => `${a} virgule ${b} mètres`)
          .replace(/(\d+)\s*m\b(?![a-zà-ÿ²°])/gi, (_, a) => `${a} mètres`)
          // Pourcentage, électricité, volumes
          .replace(/(\d+)[.,](\d+)\s*%/g, (_, a, b) => `${a} virgule ${b} pour cent`)
          .replace(/(\d+)\s*%/g, (_, a) => `${a} pour cent`)
          .replace(/(\d+)\s*V\b(?![À-ÿ])/g, (_, a) => `${a} volts`)
          .replace(/(\d+)[.,](\d+)\s*L\b(?![À-ÿ])/g, (_, a, b) => `${a} virgule ${b} litres`)
          .replace(/(\d+)\s*L\b(?![À-ÿ])/g, (_, a) => `${a} litres`)
          // Cap en degrés (après la température)
          .replace(/°/g, ' degrés')
          // Décimales restantes
          .replace(/(\d+)[.,](\d+)/g, (_, a, b) => `${a} virgule ${b}`)
          // Points cardinaux (3 lettres puis 2 puis 1 ; gère les abréviations FR avec O et EN avec W)
          .replace(/\bNNE\b/g, 'Nord-Nord-Est').replace(/\bNN[WO]\b/g, 'Nord-Nord-Ouest')
          .replace(/\bSSE\b/g, 'Sud-Sud-Est').replace(/\bSS[WO]\b/g, 'Sud-Sud-Ouest')
          .replace(/\bENE\b/g, 'Est-Nord-Est').replace(/\bESE\b/g, 'Est-Sud-Est')
          .replace(/\b[WO]N[WO]\b/g, 'Ouest-Nord-Ouest').replace(/\b[WO]S[WO]\b/g, 'Ouest-Sud-Ouest')
          .replace(/\bNE\b/g, 'Nord-Est').replace(/\bN[WO]\b/g, 'Nord-Ouest')
          .replace(/\bSE\b/g, 'Sud-Est').replace(/\bS[WO]\b/g, 'Sud-Ouest')
          .replace(/\bN\b(?!['’À-ÿ])/g, 'Nord').replace(/\bS\b(?!['’À-ÿ])/g, 'Sud')
          .replace(/\bE\b(?!['’À-ÿ])/g, 'Est').replace(/\b[WO]\b(?!['’À-ÿ])/g, 'Ouest')
          // Supprime les répétitions accidentelles ("mètres mètres")
          .replace(/\b(mètres|nœuds|degrés|milles nautiques)(?:\s+\1\b)+/gi, '$1');
      } else {
        s = s
          .replace(/(\d+(?:\.\d+)?)\s*km\s*\/\s*h\b/gi, (_, a) => `${a} kilometers per hour`)
          .replace(/(\d+(?:\.\d+)?)\s*m\s*\/\s*s\b/gi, (_, a) => `${a} meters per second`)
          .replace(/(\d+(?:\.\d+)?)\s*(?:nm|nautical\s*miles?)\b/gi, (_, a) => `${a} nautical miles`)
          .replace(/(\d+(?:\.\d+)?)\s*(?:kts?|kn|knots?)\b/gi, (_, a) => `${a} knots`)
          .replace(/(\d+(?:\.\d+)?)\s*(?:hpa|mbar)\b/gi, (_, a) => `${a} hectopascals`)
          .replace(/(\d+(?:\.\d+)?)\s*°\s*c\b/gi, (_, a) => `${a} degrees Celsius`)
          .replace(/(\d+(?:\.\d+)?)\s*°\s*f\b/gi, (_, a) => `${a} degrees Fahrenheit`)
          .replace(/(\d+(?:\.\d+)?)\s*m\b(?![a-z²°])/gi, (_, a) => `${a} meters`)
          .replace(/(\d+(?:\.\d+)?)\s*%/g, (_, a) => `${a} percent`)
          .replace(/°/g, ' degrees')
          .replace(/(\d+)[.,](\d+)/g, '$1 point $2')
          .replace(/\bNNE\b/g, 'North North East').replace(/\bNNW\b/g, 'North North West')
          .replace(/\bSSE\b/g, 'South South East').replace(/\bSSW\b/g, 'South South West')
          .replace(/\bENE\b/g, 'East North East').replace(/\bESE\b/g, 'East South East')
          .replace(/\bWNW\b/g, 'West North West').replace(/\bWSW\b/g, 'West South West')
          .replace(/\bNE\b/g, 'North East').replace(/\bNW\b/g, 'North West')
          .replace(/\bSE\b/g, 'South East').replace(/\bSW\b/g, 'South West');
      }

      return s.replace(/\s+([.,;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
    } catch (error) {
      console.error('Error in cleanForTTS:', error);
      return String(text || '');
    }
  },

  /**
   * Format number with precision
   */
  formatNumber: (value, decimals = 1, locale = 'en-US') => {
    if (typeof value !== 'number' || isNaN(value)) return 'N/A';
    try {
      return new Intl.NumberFormat(locale, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals
      }).format(value);
    } catch (error) {
      console.error('Error in formatNumber:', error);
      return value.toFixed(decimals);
    }
  },

  /**
   * Format bearing to cardinal direction
   */
  bearingToCardinal: (bearing) => {
    if (typeof bearing !== 'number' || isNaN(bearing)) return 'N/A';
    const directions = [
      'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
      'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'
    ];
    const index = Math.round(bearing / 22.5) % 16;
    return directions[index];
  },

  /**
   * Alias for TTS - backwards compatibility
   * @param {string} text
   * @param {string} lang
   */
  formatTextForTTS: function(text, lang = 'en') {
    return this.cleanForTTS(text, lang);
  },

  /**
   * Truncate text to specified length
   */
  truncate: (text, maxLength = 100) => {
    if (!text || typeof text !== 'string') return '';
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength - 3) + '...';
  },

  /**
   * Capitalize first letter
   */
  capitalize: (text) => {
    if (!text || typeof text !== 'string') return '';
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
};

// ---------------- CONVERSIONS ----------------
const conversions = {
  // Length conversions
  metersToFeet: (m) => (typeof m === 'number' && !isNaN(m) ? m * 3.28084 : null),
  feetToMeters: (ft) => (typeof ft === 'number' && !isNaN(ft) ? ft / 3.28084 : null),

  // Speed conversions
  knotsToMs: (kn) => (typeof kn === 'number' && !isNaN(kn) ? kn * 0.514444 : null),
  msToKnots: (ms) => (typeof ms === 'number' && !isNaN(ms) ? ms * 1.94384 : null),
  knotsToKmh: (kn) => (typeof kn === 'number' && !isNaN(kn) ? kn * 1.852 : null),
  kmhToKnots: (kmh) => (typeof kmh === 'number' && !isNaN(kmh) ? kmh / 1.852 : null),

  // Distance conversions
  nmToKm: (nm) => (typeof nm === 'number' && !isNaN(nm) ? nm * 1.852 : null),
  kmToNm: (km) => (typeof km === 'number' && !isNaN(km) ? km / 1.852 : null),
  nmToMiles: (nm) => (typeof nm === 'number' && !isNaN(nm) ? nm * 1.15078 : null),
  milesToNm: (miles) => (typeof miles === 'number' && !isNaN(miles) ? miles / 1.15078 : null),

  // Temperature conversions
  celsiusToFahrenheit: (c) => (typeof c === 'number' && !isNaN(c) ? (c * 9) / 5 + 32 : null),
  fahrenheitToCelsius: (f) => (typeof f === 'number' && !isNaN(f) ? ((f - 32) * 5) / 9 : null),
  celsiusToKelvin: (c) => (typeof c === 'number' && !isNaN(c) ? c + 273.15 : null),
  kelvinToCelsius: (k) => (typeof k === 'number' && !isNaN(k) ? k - 273.15 : null),

  // Angle conversions
  radToDeg: (rad) => (typeof rad === 'number' && !isNaN(rad) ? rad * (180 / Math.PI) : null),
  degToRad: (deg) => (typeof deg === 'number' && !isNaN(deg) ? deg * (Math.PI / 180) : null),

  /**
   * Normalize angle to 0-360 degrees
   */
  normalizeAngle: (angle) => {
    if (typeof angle !== 'number' || isNaN(angle)) return null;
    angle = angle % 360;
    return angle < 0 ? angle + 360 : angle;
  },

  /**
   * Calculate difference between two angles (shortest path)
   */
  angleDifference: (angle1, angle2) => {
    if (typeof angle1 !== 'number' || typeof angle2 !== 'number') return null;
    let diff = angle2 - angle1;
    while (diff > 180) diff -= 360;
    while (diff < -180) diff += 360;
    return diff;
  }
};

// ---------------- SK PATHS ----------------
const skPaths = {
  navigation: {
    speedOverGround: 'navigation.speedOverGround',
    courseOverGroundTrue: 'navigation.courseOverGroundTrue',
    courseOverGroundMagnetic: 'navigation.courseOverGroundMagnetic',
    headingTrue: 'navigation.headingTrue',
    headingMagnetic: 'navigation.headingMagnetic',
    position: 'navigation.position',
    destination: 'navigation.destination',
    rateOfTurn: 'navigation.rateOfTurn'
  },
  environment: {
    depthBelowKeel: 'environment.depth.belowKeel',
    depthBelowTransducer: 'environment.depth.belowTransducer',
    depthBelowSurface: 'environment.depth.belowSurface',
    wind: {
      speedApparent: 'environment.wind.speedApparent',
      angleApparent: 'environment.wind.angleApparent',
      speedTrue: 'environment.wind.speedTrue',
      angleTrue: 'environment.wind.angleTrue',
      angleTrueWater: 'environment.wind.angleTrueWater',
      directionTrue: 'environment.wind.directionTrue'
    },
    water: {
      temperature: 'environment.water.temperature'
    },
    outside: {
      airTemperature: 'environment.outside.temperature',
      pressure: 'environment.outside.pressure',
      humidity: 'environment.outside.humidity'
    }
  },
  electrical: {
    batteries: 'electrical.batteries',
    shore: 'electrical.shore',
    solar: 'electrical.solar',
    inverters: 'electrical.inverters'
  },
  propulsion: {
    mainEngine: 'propulsion.mainEngine',
    port: 'propulsion.port',
    starboard: 'propulsion.starboard'
  },
  notifications: 'notifications',
  ocearo: {
    context: 'ocearo.context',
    brief: 'ocearo.brief',
    logbook: 'ocearo.logbook',
    mode: 'ocearo.mode',
    persona: 'ocearo.persona',
    language: 'ocearo.language',
    sailAdvice: 'ocearo.sailAdvice',
    status: 'ocearo.status'
  }
};

// ---------------- NUMBERS ----------------
/** The value when it is a real number, null otherwise (never NaN, never 0 for "unknown"). */
const finiteOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// ---------------- DESTINATION ----------------
/**
 * A destination as { name, latitude, longitude }, whatever shape it was stored
 * in: a bare position, { waypoint }, { position }, or a Signal K position value.
 * @returns {{name: string|null, latitude: number, longitude: number}|null}
 */
const normaliseDestination = (destination) => {
  if (!destination || typeof destination !== 'object') return null;
  const point = [destination, destination.waypoint, destination.position, destination.value,
    destination.waypoint?.position]
    .find(p => finiteOrNull(p?.latitude) !== null && finiteOrNull(p?.longitude) !== null);
  if (!point) return null;
  if (Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180) return null;
  return {
    name: destination.name || destination.waypoint?.name || point.name || null,
    latitude: point.latitude,
    longitude: point.longitude
  };
};

/**
 * True wind from the masthead's apparent wind. Stopped, they are the same;
 * under way the boat's own speed has to be taken off.
 * @param {number} speed      apparent wind speed, m/s
 * @param {number} angle      apparent wind angle, radians, > 0 on starboard
 * @param {number} boatSpeed  m/s, unknown counts as stopped
 * @returns {{ speed: number, angle: number }|null}  null when it cannot be told
 */
const STOPPED_MS = 0.5;
const trueWindFromApparent = (speed, angle, boatSpeed) => {
  if (!Number.isFinite(speed)) return null;
  if (!Number.isFinite(boatSpeed) || boatSpeed < STOPPED_MS) return { speed, angle };
  if (!Number.isFinite(angle)) return null;
  const x = speed * Math.cos(angle) - boatSpeed;
  const y = speed * Math.sin(angle);
  return { speed: Math.hypot(x, y), angle: Math.atan2(y, x) };
};

module.exports = {
  trueWindFromApparent,
  textUtils,
  conversions,
  skPaths,
  finiteOrNull,
  normaliseDestination
};
