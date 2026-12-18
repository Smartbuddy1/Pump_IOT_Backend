function measurement(raw, min, max) {
  if (raw == null) return null;
  const match = String(raw).trim().match(/^(-?\d+(?:\.\d+)?)\s*(?:°?C|%|ppm)?$/i);
  if (!match) return null;
  const value = Number(match[1]);
  return value >= min && value <= max ? value : null;
}

function waterReading(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (['0','low','empty'].includes(text)) return { status: 'Low', numeric: 10 };
  if (['1','normal','high','ok'].includes(text)) return { status: 'Normal', numeric: 85 };
  const numeric = measurement(raw, 0, 100);
  return { status: numeric === null ? null : (numeric <= 20 ? 'Low' : 'Normal'), numeric };
}

// Input starts immediately after LIVE_DATA. A trailing water flag wins
// ambiguous numeric frames, including those with a % on humidity.
function parseTelemetryCsv(fields) {
  const [temp, second, third, fourth, fifth, sixth, seventh] = fields;
  const isWaterFlag = value => /^(0|1|normal|low|empty)$/i.test(value);
  const legacy = /^(low|empty|normal|ok|high)$/i.test(second) || /%$/.test(third);
  if (fields.length === 4 || (fields.length >= 6 && (
    legacy || (!isWaterFlag(sixth) && !isWaterFlag(seventh))
  ))) {
    // Legacy: temperature, water, humidity, VOC[, NH3, H2S[, smoke]]
    return { rawTemp: temp, rawWater: second, rawHum: third, rawOdour: fourth,
      rawNh3: fifth, rawH2s: sixth, rawSmoke: seventh };
  }

  // Hardware: temperature, humidity, VOC, NH3, H2S[, smoke, water | water, smoke | water]
  const waterLast = isWaterFlag(seventh);
  return { rawTemp: temp, rawHum: second, rawOdour: third, rawNh3: fourth,
    rawH2s: fifth, rawSmoke: waterLast ? sixth : seventh, rawWater: waterLast ? seventh : sixth };
}

module.exports = { measurement, waterReading, parseTelemetryCsv };
