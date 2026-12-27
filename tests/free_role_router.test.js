import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FreeRoleRouter, OpenRouterFreeClient } from '../src/llm/freeRoleRouter.js';

test('OpenRouter sends only free router, zero price cap, no paid fallback, and supports JSON', async () => {
  const client = new OpenRouterFreeClient({ apiKey: 'fake-test-key', fetchImpl: async (url, opts) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'openrouter/free');
    assert.equal(body.models, undefined);
    assert.deepEqual(body.provider.max_price, { prompt: 0, completion: 0 });
    assert.equal(body.response_format.type, 'json_schema');
    return new Response(JSON.stringify({ model: 'test/free', choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { cost: 0, total_tokens: 3 } }));
  } });
  const result = await client.generate({ model: 'paid-model', userMessage: 'test', responseJsonSchema: { type: 'object' } });
  assert.equal(result.costUsd, 0);
  assert.equal(result.provider, 'openrouter');
  assert.equal(result.tokensUsed, 3);
});

test('PM uses OpenRouter, architect uses existing Gemini, and errors fail over without simulation', async () => {
  const calls = [];
  const gemini = { apiKey: 'fake-g', generate: async () => { calls.push('gemini'); return { text: 'live', provider: 'google' }; } };
  const openrouter = { apiKey: 'fake-o', generate: async () => { calls.push('openrouter'); return { text: 'live', provider: 'openrouter' }; } };
  const router = new FreeRoleRouter({ gemini, openrouter, simulationMode: false });
  assert.equal((await router.generate({ role: 'PM' })).providerKey, 'openrouter');
  assert.equal((await router.generate({ role: 'ARCHITECT' })).providerKey, 'gemini');
  assert.deepEqual(calls, ['openrouter', 'gemini']);
  gemini.generate = async () => ({ text: 'mock', simulated: true });
  assert.equal((await router.generate({ role: 'ARCHITECT' })).fallbackTriggered, true);
  openrouter.generate = async () => { throw new Error('429'); };
  await assert.rejects(router.generate({ role: 'PM' }), /Live AI providers unavailable/);
  assert.doesNotMatch(JSON.stringify(router.getRoutingStatus()), /fake-/);
});

test('429 receives cooldown, and incomplete responses are rejected', async () => {
  let calls = 0;
  const client = new OpenRouterFreeClient({ apiKey: 'fake', fetchImpl: async () => { calls++; return new Response('', { status: 429 }); } });
  await assert.rejects(client.generate({}), /429/);
  await assert.rejects(client.generate({}), /quota/);
  assert.equal(calls, 1);
  const incomplete = new OpenRouterFreeClient({ apiKey: 'fake', fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] })) });
  await assert.rejects(incomplete.generate({}), /incomplete/);
});

test('PM selects DeepSeek free model and falls back only to free router if unavailable', async () => {
  const models = [];
  const client = new OpenRouterFreeClient({ apiKey: 'fake', fetchImpl: async (_url, opts) => {
    const body = JSON.parse(opts.body);
    models.push(body.model);
    assert.equal(body.models, undefined);
    assert.deepEqual(body.provider.max_price, { prompt: 0, completion: 0 });
    if (models.length === 1) return new Response('', { status: 404 });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"requirements":[]}' }, finish_reason: 'stop' }], usage: { cost: 0 } }));
  } });
  const result = await client.generate({ role: 'PM', model: 'paid-model', responseMimeType: 'application/json' });
  assert.deepEqual(models, ['deepseek/deepseek-v4-flash-0731:free', 'openrouter/free']);
  assert.equal(result.fallbackTriggered, true);
  assert.equal(result.costUsd, 0);
  assert.equal(result.modelUsed, 'openrouter/free');
});

test('PM quota failure does not burn a second shared-quota request', async () => {
  let calls = 0;
  const client = new OpenRouterFreeClient({ apiKey: 'fake', fetchImpl: async () => { calls++; return new Response('', { status: 429 }); } });
  await assert.rejects(client.generate({ role: 'PM' }), /429/);
  assert.equal(calls, 1);
});
