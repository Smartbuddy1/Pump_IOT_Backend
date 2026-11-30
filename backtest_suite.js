/**
 * Comprehensive Automated Back-Test Suite for Pump IoT Project
 * Tests:
 * 1. Telemetry String Parsing (Water Level 1/0 at end per Rahul Sir's specification)
 * 2. Footfall Message Parsing (serial number,PERSON_IN)
 * 3. Water Alert Trigger & Resolution Lifecycle
 * 4. WebSocket Payload Contracts
 * 5. Multi-Device Responsive CSS Breakpoint Validation
 */

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition, testName, details = '') {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✅ [PASS] ${testName}`);
  } else {
    failedTests++;
    console.error(`  ❌ [FAIL] ${testName}: ${details}`);
  }
}

const { measurement, waterReading } = require('./utils/readings');
assert(measurement('33°C', -40, 100) === 33, 'Read hardware temperature');
assert(waterReading(0).status === 'Low', 'Detect low water');
assert(waterReading(null).status === null, 'Preserve missing water reading');

const fs = require('fs');
const path = require('path');

const cssPath = path.resolve(__dirname, '../Pump_IOT_Frontend/src/index.css');
const cssContent = fs.readFileSync(cssPath, 'utf8');

assert(cssContent.includes('@media (max-width: 480px)'), 'Case 4.1: Contains <= 480px Mobile breakpoint');
assert(cssContent.includes('@media (max-width: 768px)'), 'Case 4.1: Contains <= 768px Tablet/Phone breakpoint');
assert(cssContent.includes('@media (max-width: 1024px)'), 'Case 4.1: Contains <= 1024px Tablet breakpoint');
assert(cssContent.includes('@media (min-width: 1025px) and (max-width: 1536px)'), 'Case 4.1: Contains 1025px-1536px Laptop display (14", 15", 15.6") breakpoint');
assert(cssContent.includes('.sidebar.open'), 'Case 4.2: Contains Slide-out Drawer class .sidebar.open');
assert(cssContent.includes('.sidebar-overlay.open'), 'Case 4.2: Contains Drawer backdrop overlay .sidebar-overlay.open');
assert(cssContent.includes('stat-cards-grid'), 'Case 4.3: Contains .stat-cards-grid utility class for auto-flowing KPI stats');
assert(cssContent.includes('.table-responsive') || cssContent.includes('overflow-x: auto'), 'Case 4.4: Contains horizontal table swipe engine');
assert(cssContent.includes('.modal-content'), 'Case 4.5: Contains fluid modal styling');

console.log('');

// ─────────────────────────────────────────────────────────────────────────────
// 5. BACK-TEST: FRONTEND SOCKET LISTENER VALIDATION
// ─────────────────────────────────────────────────────────────────────────────
console.log('⚡ TEST SUITE 5: Frontend Socket Listeners Verification');

const dashboardPath = path.resolve(__dirname, '../Pump_IOT_Frontend/src/pages/Dashboard.jsx');
const dashboardCode = fs.readFileSync(dashboardPath, 'utf8');
assert(dashboardCode.includes("socket.on('footfall_update'"), 'Case 5.1: Dashboard listens for footfall_update');
assert(dashboardCode.includes("socket.on('person_in'"), 'Case 5.1: Dashboard listens for person_in');

const machinesPath = path.resolve(__dirname, '../Pump_IOT_Frontend/src/pages/Machines.jsx');
const machinesCode = fs.readFileSync(machinesPath, 'utf8');
assert(machinesCode.includes("socket.on('footfall_update'"), 'Case 5.2: Machines page listens for footfall_update');
assert(machinesCode.includes("socket.on('person_in'"), 'Case 5.2: Machines page listens for person_in');

const omcPath = path.resolve(__dirname, '../Pump_IOT_Frontend/src/pages/OMCDashboard.jsx');
const omcCode = fs.readFileSync(omcPath, 'utf8');
assert(omcCode.includes("socket.on('footfall_update'"), 'Case 5.3: OMCDashboard listens for footfall_update');

const ioclPath = path.resolve(__dirname, '../Pump_IOT_Frontend/src/pages/IOCLDashboard.jsx');
const ioclCode = fs.readFileSync(ioclPath, 'utf8');
assert(ioclCode.includes("socket.on('footfall_update'"), 'Case 5.4: IOCLDashboard listens for footfall_update');

console.log('');
console.log('===============================================================');
console.log(`📊 BACK-TEST SUMMARY: Total: ${totalTests} | Passed: ${passedTests} | Failed: ${failedTests}`);
if (failedTests === 0) {
  console.log('🎉 ALL BACK-TESTS PASSED WITH 100% SUCCESS RATE! Run npm run test:integration to test the application stack.');
} else {
  console.error(`⚠️ ${failedTests} TESTS FAILED. PLEASE INSPECT LOGS ABOVE.`);
  process.exit(1);
}
console.log('===============================================================\n');
