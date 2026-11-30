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

module.exports = { measurement, waterReading };
