const { body } = require('express-validator');

const MAX_PG_INT = 2147483647;
const ALLOWED_STATUSES = ['ACTIVE', 'Active', 'INACTIVE', 'Inactive', 'Running', 'Offline', 'Maintenance', 'Warning', 'Critical', 'ONLINE', 'OPERATIONAL'];

const sharedOptionalMachineFields = [
  body('type')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 50 }).withMessage('Machine Type must not exceed 50 characters'),
  body('status')
    .optional({ values: 'null' })
    .isIn(ALLOWED_STATUSES).withMessage('Invalid machine status'),
  body('health_score')
    .optional({ values: 'null' })
    .isInt({ min: 0, max: 100 }).withMessage('Health score must be between 0 and 100'),
  body(['last_maintenance', 'install_date', 'created_at'])
    .optional({ values: 'falsy' })
    .isISO8601().withMessage('Date fields must be a valid ISO date'),
  body(['wifi_name', 'wifiName'])
    .optional({ values: 'falsy' })
    .isString().withMessage('Wi-Fi SSID must be a string')
    .isLength({ max: 100 }).withMessage('Wi-Fi SSID must not exceed 100 characters')
    .matches(/^[^\r\n,\x00-\x1f]+$/).withMessage('Wi-Fi SSID cannot contain commas or control characters'),
  body(['wifi_password', 'wifiPassword'])
    .optional({ values: 'falsy' })
    .isString().withMessage('Wi-Fi Password must be a string')
    .isLength({ max: 128 }).withMessage('Wi-Fi Password must not exceed 128 characters')
    .matches(/^[^\r\n\x00-\x1f]+$/).withMessage('Wi-Fi Password cannot contain newline or control characters'),
  body([
    'temp_limit_low', 'tempLimitLow', 'temp_limit_medium', 'tempLimitMedium', 'temp_limit_danger', 'tempLimitDanger',
    'humidity_limit_low', 'humidityLimitLow', 'humidity_limit_medium', 'humidityLimitMedium', 'humidity_limit_danger', 'humidityLimitDanger',
    'odour_limit_low', 'odourLimitLow', 'odour_limit_medium', 'odourLimitMedium', 'odour_limit_danger', 'odourLimitDanger',
    'nh3_limit_low', 'nh3LimitLow', 'nh3_limit_danger', 'nh3LimitDanger',
    'h2s_limit_low', 'h2sLimitLow', 'h2s_limit_danger', 'h2sLimitDanger',
    'smoke_limit_low', 'smokeLimitLow', 'smoke_limit_danger', 'smokeLimitDanger',
    'water_level_trigger', 'waterLevelTrigger', 'waterLimitLow'
  ])
    .optional({ values: 'falsy' })
    .isLength({ max: 50 }).withMessage('Sensor limit exceeds maximum length')
];

// Device serials also form a single MQTT topic segment and username.
exports.machineValidation = [
  body('name')
    .trim()
    .notEmpty().withMessage('Machine Name is required')
    .matches(/^[^/+#\s\x00-\x1f]+$/).withMessage('Use a single device serial without topic separators or whitespace')
    .isLength({ max: 100 }).withMessage('Machine Name must not exceed 100 characters'),
  body('ro_id')
    .custom((value, { req }) => {
      if (req.user?.role === 'RO Manager') return true;
      const effective = value ?? req.body?.roId;
      if (effective === undefined || effective === null || String(effective).trim() === '') {
        throw new Error('RO ID is required');
      }
      const num = Number(effective);
      if (!/^\d+$/.test(String(effective).trim()) || !Number.isSafeInteger(num) || num < 1 || num > MAX_PG_INT) {
        throw new Error('RO ID must be a valid integer');
      }
      return true;
    }),
  ...sharedOptionalMachineFields
];

exports.machineUpdateValidation = [
  body('name')
    .optional()
    .trim()
    .notEmpty().withMessage('Machine Name cannot be empty')
    .matches(/^[^/+#\s\x00-\x1f]+$/).withMessage('Use a single device serial without topic separators or whitespace')
    .isLength({ max: 100 }).withMessage('Machine Name must not exceed 100 characters'),
  body(['ro_id', 'roId'])
    .optional({ values: 'null' })
    .isInt({ min: 1, max: MAX_PG_INT }).withMessage('RO ID must be a valid integer'),
  ...sharedOptionalMachineFields
];
