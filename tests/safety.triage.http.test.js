'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const router = require('../src/routes/safety.triage');
test('independent safety triage returns bounded non-persistent results', async () => {
  const app = express();
  app.use(express.json());
  app.use('/safety', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const post = async body => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/safety', {
      method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body)
    });
    return {status: response.status, body: await response.json()};
  };
  try {
    for (const observations of [
      ...['engine light flashing','SES flashing','no brakes','brakes went out','pedal goes to floor','car on fire','fuel leaking','steam from hood','zero oil pressure','lost steering'].map(text=>({symptoms:[text]})),
      ...['check engine light flickering','brake pedal slowly drops','smoke pouring from under the hood','gas pouring from tank','engine is overheating','steam from under the hood','temp gauge in the red','oil light is on','oil pressure dropped','steering wheel locked, cannot turn it'].map(text=>({symptoms:[text]})),
      ...['transmission locked up','lost propulsion while driving','wheel coming off','missing several lug nuts'].map(text=>({symptoms:[text]})),
      ...['stuck throttle','gas pedal stuck down','car accelerates on its own','accelerator pedal will not return'].map(text=>({symptoms:[text]})),
      ...['engine caught fire','my brakes stopped working','gas leaking under the car','temp gauge maxed out','oil light flickering at idle',"engine races and won't slow down",'lug nuts are loose','dropped out of gear','exhaust fumes in the cabin','tire blew out','tie rod separated','car rolls in park','hood flew up','sparks from wiring'].map(text=>({symptoms:[text]})),
      {symptoms:['Check engine light flashing']},
      {notes:['Brake pedal sinks to the floor']},
      {symptoms:['Flashing CEL'], mechanicNotices:['Brake pedal sinking']}
    ]) {
      const {status,body} = await post(observations);
      assert.equal(status,200);
      assert.equal(body.triggered,true);
      assert.equal(body.persisted,false);
      assert.equal(body.repairAuthorized,false);
      assert.equal(body.result.driveDisposition,'DO_NOT_DRIVE');
      assert.equal(body.result.diagnosticStatus,'SAFETY_TRIAGE_ONLY');
      assert.match(body.result.safetyWarning,/tow/i);
      assert.deepEqual(body.result.repairSteps,[]);
      assert.equal(body.jobId,undefined);
      assert.equal(body.estimate,undefined);
    }
    for(const text of ['no stuck throttle','throttle stuck last year and repaired','throttle position sensor code P0121','no exhaust fumes in the cabin','tie rod play','tire pressure low','hood latch inspection','no sparks from wiring']) {
      const negative=await post({symptoms:[text]});assert.equal(negative.status,200);assert.equal(negative.body.triggered,false,text);assert.equal(negative.body.result,null);
    }
    const normal = await post({symptoms:['Check engine light steady, not flashing']});
    assert.equal(normal.body.triggered,false);
    assert.equal(normal.body.result,null);
    for (const invalid of [{}, {symptoms:'brake pedal sinks'}, {symptoms:['x'.repeat(2001)]}, {jobId:'fake'}]) {
      assert.equal((await post(invalid)).status,400);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('#373 safety triage returns non-hold advisories, and none under a hold', async () => {
  const app = express();
  app.use(express.json());
  app.use('/safety', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const post = async body => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/safety', {
      method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body)
    });
    return {status: response.status, body: await response.json()};
  };
  try {
    const grinding = await post({symptoms:['grinding brakes']});
    assert.equal(grinding.status,200);
    assert.equal(grinding.body.triggered,false);
    assert.equal(grinding.body.result,null);
    assert.deepEqual(grinding.body.advisories.map(a=>a.class),['brakeGrinding']);
    const airbag = await post({mechanicNotices:['SRS light is on']});
    assert.deepEqual(airbag.body.advisories.map(a=>a.class),['restraintWarning']);
    const held = await post({symptoms:['spongy brake pedal','airbag light on']});
    assert.equal(held.body.triggered,true);
    assert.deepEqual(held.body.advisories,[]);
    const plain = await post({symptoms:['rough idle']});
    assert.deepEqual(plain.body.advisories,[]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
