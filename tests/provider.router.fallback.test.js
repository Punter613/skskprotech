'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const aiClient = require('../src/services/ai/aiClient');
const groqProvider = require('../src/services/ai/providers/groq');
const geminiProvider = require('../src/services/ai/providers/gemini');

function normalizedGeminiResponse(reason) {
  return {
    choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
    usage: { total_tokens: 1 },
    _provider: 'gemini',
    _fallbackReason: reason
  };
}

function normalizedGroqResponse() {
  return {
    choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
    usage: { total_tokens: 1 },
    _provider: 'groq',
    _fallbackReason: null
  };
}

function diagnoseRequestPayload() {
  return {
    messages: [
      { role: 'system', content: 'You are the expert diagnostic logic unit of SKSK ProTech.' },
      {
        role: 'user',
        content: `DIAGNOSTIC_EVIDENCE_PACKET_V1:\n${JSON.stringify({
          stage: 'DIAGNOSE',
          dtcs: ['P0300', 'P0171']
        })}`
      }
    ],
    max_tokens: 2500,
    response_format: { type: 'json_object' }
  };
}

async function withProviderMocks(fn) {
  const originalGroqChat = groqProvider.chat;
  const originalGeminiChat = geminiProvider.chat;
  const originalGeminiConfigured = geminiProvider.isConfigured;
  const originalGroqKey = process.env.GROQ_API_KEY;

  aiClient.setProvider('groq');

  try {
    await fn();
  } finally {
    groqProvider.chat = originalGroqChat;
    geminiProvider.chat = originalGeminiChat;
    geminiProvider.isConfigured = originalGeminiConfigured;
    aiClient.setProvider('groq');

    if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = originalGroqKey;
  }
}

test('missing GROQ_API_KEY falls back to Gemini exactly once through aiClient', async () => {
  await withProviderMocks(async () => {
    delete process.env.GROQ_API_KEY;

    let groqCalls = 0;
    let geminiCalls = 0;
    let capturedPayload;

    groqProvider.chat = async () => {
      groqCalls++;
      throw new Error('Groq adapter should not be called without a key when Gemini is configured');
    };
    geminiProvider.isConfigured = () => true;
    geminiProvider.chat = async (payload) => {
      geminiCalls++;
      capturedPayload = payload;
      return normalizedGeminiResponse(payload.fallbackReason);
    };

    const result = await aiClient.aiChat({
      messages: [{ role: 'user', content: 'diagnose this' }],
      model: 'openai/gpt-oss-120b',
      temperature: 0.2,
      max_tokens: 500
    });

    assert.equal(groqCalls, 0);
    assert.equal(geminiCalls, 1);
    assert.equal(capturedPayload.fallbackReason, 'GROQ_NOT_CONFIGURED');
    assert.match(capturedPayload.model, /^gemini-/i);
    assert.equal(result._provider, 'gemini');
    assert.equal(result._fallbackReason, 'GROQ_NOT_CONFIGURED');
    assert.equal(result.choices[0].message.content, '{"ok":true}');
  });
});

test('retryable Groq runtime failure falls back to Gemini exactly once', async () => {
  await withProviderMocks(async () => {
    process.env.GROQ_API_KEY = 'test-only-key';

    let groqCalls = 0;
    let geminiCalls = 0;
    let capturedPayload;

    groqProvider.chat = async () => {
      groqCalls++;
      throw Object.assign(new Error('Rate limit reached'), {
        status: 429,
        code: 'rate_limit_exceeded'
      });
    };
    geminiProvider.isConfigured = () => true;
    geminiProvider.chat = async (payload) => {
      geminiCalls++;
      capturedPayload = payload;
      return normalizedGeminiResponse(payload.fallbackReason);
    };

    const result = await aiClient.aiChat({
      messages: [{ role: 'user', content: 'estimate this' }],
      model: 'openai/gpt-oss-120b',
      response_format: { type: 'json_object' }
    });

    assert.equal(groqCalls, 1);
    assert.equal(geminiCalls, 1);
    assert.equal(capturedPayload.fallbackReason, 'RATE_LIMIT_EXCEEDED_429');
    assert.match(capturedPayload.model, /^gemini-/i);
    assert.equal(result._provider, 'gemini');
    assert.equal(result._fallbackReason, 'RATE_LIMIT_EXCEEDED_429');
  });
});

test('retryable Gemini runtime failure falls back to Groq exactly once with provenance', async () => {
  await withProviderMocks(async () => {
    process.env.GROQ_API_KEY = 'test-only-key';
    aiClient.setProvider('gemini');
    geminiProvider.isConfigured = () => true;

    let groqCalls = 0;
    let geminiCalls = 0;
    let capturedPayload;

    geminiProvider.chat = async () => {
      geminiCalls++;
      throw Object.assign(new Error('This model is currently experiencing high demand.'), {
        status: 503,
        code: 'UNAVAILABLE'
      });
    };
    groqProvider.chat = async payload => {
      groqCalls++;
      capturedPayload = payload;
      return normalizedGroqResponse();
    };

    const request = diagnoseRequestPayload();
    const result = await aiClient.aiChat(request);

    assert.equal(geminiCalls, 1);
    assert.equal(groqCalls, 1);
    assert.deepEqual(capturedPayload, request);
    assert.equal(result._provider, 'groq');
    assert.equal(result._fallbackReason, 'UNAVAILABLE_503');
    assert.equal(result.choices[0].message.content, '{"ok":true}');
  });
});

test('direct Gemini and Groq fallback receive the same Diagnose semantic schema', async () => {
  await withProviderMocks(async () => {
    process.env.GROQ_API_KEY = 'test-only-key';

    const capturedPayloads = [];
    geminiProvider.isConfigured = () => true;
    geminiProvider.chat = async payload => {
      capturedPayloads.push(payload);
      const response = normalizedGeminiResponse(payload.fallbackReason || null);
      response.choices[0].message.content = JSON.stringify({ urgency: 'soon', safetyRisk: false, primaryCause: 'test', secondaryCauses: [], codeExplanations: { P0300: 'test', P0171: 'test' }, probability: [], repairSteps: [], proTips: [], recommendedTests: [], additionalChecks: [], estimatedRepairTime: 'unknown', notes: 'test' });
      return response;
    };

    aiClient.setProvider('gemini');
    await aiClient.aiChat(diagnoseRequestPayload());

    aiClient.setProvider('groq');
    groqProvider.chat = async () => {
      throw Object.assign(new Error('Rate limit reached'), {
        status: 429,
        code: 'rate_limit_exceeded'
      });
    };
    await aiClient.aiChat(diagnoseRequestPayload());

    assert.equal(capturedPayloads.length, 2);
    assert.deepEqual(capturedPayloads[0].response_format, capturedPayloads[1].response_format);
    assert.equal(capturedPayloads[0].fallbackReason, undefined);
    assert.equal(capturedPayloads[1].fallbackReason, 'RATE_LIMIT_EXCEEDED_429');

    const schema = capturedPayloads[0].response_format.json_schema.schema;
    for (const field of ['codeExplanations', 'repairSteps', 'proTips', 'estimatedRepairTime']) {
      assert.ok(schema.properties[field], `${field} must be present for both Gemini paths`);
    }
    assert.equal(Object.hasOwn(schema.properties, 'knownIssues'), false);
  });
});

test('priority deduplicates and rejects invalid structured output', async () => {
  await withProviderMocks(async () => {
    const old = process.env.AI_PROVIDER_PRIORITY;
    try {
      process.env.AI_PROVIDER_PRIORITY = 'groq,groq,gemini';
      process.env.GROQ_API_KEY = 'test-only-key';
      geminiProvider.isConfigured = () => true;
      let calls = 0;
      groqProvider.chat = async () => { calls++; return normalizedGroqResponse(); };
      geminiProvider.chat = async () => ({choices:[{message:{content:'{"answer":"valid"}'},finish_reason:'stop'}]});
      const result = await aiClient.aiChat({messages:[{role:'user',content:'test'}],response_format:{type:'json_schema',json_schema:{schema:{type:'object',required:['answer'],additionalProperties:false,properties:{answer:{type:'string'}}}}}});
      assert.equal(calls,1);
      assert.equal(result._provider,'gemini');
      assert.equal(result._fallbackReason,'HTTP_502');
    } finally { if (old === undefined) delete process.env.AI_PROVIDER_PRIORITY; else process.env.AI_PROVIDER_PRIORITY = old; }
  });
});

test('shared deadline aborts in-flight provider and prevents fallback', async () => {
  await withProviderMocks(async () => {
    const old = process.env.AI_REQUEST_DEADLINE_MS;
    try {
      process.env.AI_REQUEST_DEADLINE_MS = '30';
      process.env.GROQ_API_KEY = 'test-only-key';
      geminiProvider.isConfigured = () => true;
      let signal, fallback = 0;
      groqProvider.chat = async p => { signal = p.signal; return new Promise(() => {}); };
      geminiProvider.chat = async () => { fallback++; return normalizedGeminiResponse(null); };
      await assert.rejects(aiClient.aiChat({messages:[{role:'user',content:'test'}]}), {code:'request_timeout'});
      assert.equal(signal.aborted,true);
      assert.equal(fallback,0);
    } finally { if (old === undefined) delete process.env.AI_REQUEST_DEADLINE_MS; else process.env.AI_REQUEST_DEADLINE_MS = old; }
  });
});

test('authentication failure does not fall back', async () => {
  await withProviderMocks(async () => {
    process.env.GROQ_API_KEY = 'test-only-key';
    geminiProvider.isConfigured = () => true;
    let fallback = 0;
    groqProvider.chat = async () => { throw Object.assign(new Error('auth'),{status:401}); };
    geminiProvider.chat = async () => { fallback++; return normalizedGeminiResponse(null); };
    await assert.rejects(aiClient.aiChat({messages:[{role:'user',content:'test'}]}), {status:401});
    assert.equal(fallback,0);
  });
});
test('malformed messages never reach a provider', async () => {
  await withProviderMocks(async () => {
    process.env.GROQ_API_KEY = 'test-only-key';
    geminiProvider.isConfigured = () => true;
    let calls = 0;
    groqProvider.chat = geminiProvider.chat = async () => { calls++; return normalizedGroqResponse(); };
    for (const messages of [undefined, null, {}, [], [null], [{role:'user'}]]) {
      await assert.rejects(require('../src/services/ai/providerRouter').routeProvider({messages}), {code:'PROVIDER_NOT_CONFIGURED'});
    }
    assert.equal(calls,0);
  });
});
