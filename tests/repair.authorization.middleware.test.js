'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { authorizeJobRepair } = require('../src/middleware/repair.authorization.middleware');

test('job adapter rejects VERIFIED state without a bounded mechanic-confirmed cause', () => {
  const result = authorizeJobRepair({ status: 'VERIFIED', verification: { confirmed: true }, tests: [{ name: 'test', result: 'done' }] });
  assert.equal(result.authorized, false);
});

test('job adapter authorizes only persisted explicit verification plus bounded cause', () => {
  const result = authorizeJobRepair({
    status: 'VERIFIED',
    verification: {
      confirmed: true,
      confirmedCause: 'right front wheel speed sensor circuit',
      conclusion: 'sensor physically damaged and signal fault confirmed',
      evidenceTestIds: ['sensor-test']
    },
    tests: [{ id:'sensor-test', name: 'wheel speed comparison', result: 'RF signal invalid', evidenceRole:'CONFIRMS', confirmedFault:'right front wheel speed sensor circuit' }]
  });
  assert.equal(result.authorized, true);
  assert.equal(result.repairScope[0].component, 'right front wheel speed sensor circuit');
});

test('job adapter cannot bypass selected confirmation evidence or manufacture a conclusion', () => {
  const physical = {id:'physical',result:'RF signal invalid',evidenceRole:'CONFIRMS',confirmedFault:'wheel speed sensor'};
  const verification = {confirmed:true,confirmedCause:'wheel speed sensor',conclusion:'RF sensor damaged',evidenceTestIds:['physical']};
  const job = {status:'VERIFIED',verification,tests:[physical]};
  assert.equal(authorizeJobRepair(job).authorized,true);
  assert.equal(authorizeJobRepair({...job,verification:{...verification,evidenceTestIds:[]}}).authorized,false);
  assert.equal(authorizeJobRepair({...job,verification:{...verification,conclusion:'',notes:'Old note'}}).authorized,false);
  assert.equal(authorizeJobRepair({...job,tests:[{...physical,evidenceRole:'SUPPORTS'}]}).authorized,false);
  assert.equal(authorizeJobRepair({...job,tests:[physical,physical]}).authorized,false);
});
