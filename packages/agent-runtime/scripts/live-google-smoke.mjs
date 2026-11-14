// Opt-in only: synthetic data, no filesystem tools, at most four provider requests.
// Run from the repository root: node --import tsx packages/agent-runtime/scripts/live-google-smoke.mjs
// GOOGLE_API_KEY takes precedence; GOOGLE_API_KEY_FILE accepts plain text or macOS RTF.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { streamSimple } from '@earendil-works/pi-ai/api/google-generative-ai';
import { agentModel, runAgentTurn } from '../src/index.ts';

let key = process.env.GOOGLE_API_KEY;
if (!key) {
  const path = process.env.GOOGLE_API_KEY_FILE;
  if (!path) throw new Error('Set GOOGLE_API_KEY or GOOGLE_API_KEY_FILE explicitly.');
  const raw = path.endsWith('.rtf')
    ? execFileSync('textutil', ['-convert', 'txt', '-stdout', path], { encoding: 'utf8' })
    : readFileSync(path, 'utf8');
  key = raw.trim().replace(/^google\s+api\s+key\s*=\s*/i, '').trim();
}
if (!key || /\s/.test(key)) throw new Error('Expected one API key, with no whitespace.');
const redact = (value) => String(value).split(key).join('[REDACTED]').replace(/AIza[\w-]+/g, '[REDACTED]');
const model = {
  id: process.env.GOOGLE_SMOKE_MODEL || 'gemini-3.8-flash', name: 'Google live smoke',
  provider: 'google', api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  reasoning: false, input: ['text'], contextWindow: 1048576, maxTokens: 512,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
let requests = 0, deltas = 0, toolCalls = 0;
const transcript = [];
const runtimeModel = agentModel(model, (m, context, options) => {
  if (++requests > 4) throw new Error('Smoke request budget exceeded');
  return streamSimple(m, context, { ...options, apiKey: key, maxTokens: 512, maxRetries: 0, temperature: 0 });
});
const sink = {
  textDelta: () => { deltas++; },
  message: async ({ message }) => { transcript.push(JSON.parse(JSON.stringify(message))); },
  toolStarted: async () => { toolCalls++; },
  toolFinished: async () => {},
  turnCommitted: async ({ toolResults }) => { transcript.push(...JSON.parse(JSON.stringify(toolResults))); },
};
const tools = [{
  name: 'synthetic_lookup', version: '1', label: 'Synthetic lookup', replay: 'safe',
  description: 'Returns the synthetic calibration value. Call once when asked to look it up.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  execute: async () => ({ text: 'The synthetic calibration value is 37.' }),
}];
const results = [];
try {
  for (const prompt of [
    'Call synthetic_lookup once and report the calibration value.',
    'Using only our previous conversation, what is that value plus 5? Do not call a tool.',
  ]) {
    transcript.push({ role: 'user', content: prompt, timestamp: Date.now() });
    const outcome = await runAgentTurn({
      sessionId: 'synthetic-live-smoke', model: runtimeModel, attribution: 'none',
      systemPrompt: 'This is a synthetic integration test. Follow the user instructions. Answer in one short sentence.',
      tools, transcript: JSON.parse(JSON.stringify(transcript)), sink, signal: AbortSignal.timeout(45000),
    });
    results.push({ status: outcome.status, failureCode: outcome.failureCode, error: outcome.errorMessage, tokens: outcome.usage.totalTokens });
    if (outcome.status !== 'succeeded') break;
  }
  const last = transcript.filter(m => m.role === 'assistant').at(-1);
  const answer = (last?.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  console.log(redact(JSON.stringify({ model: model.id, requests, deltas, toolCalls, results, answer }, null, 2)));
  assert.equal(results.length, 2);
  assert.ok(results.every(r => r.status === 'succeeded'));
  assert.equal(toolCalls, 1);
  assert.ok(deltas > 0);
  assert.match(answer, /42/);
  assert.ok(!JSON.stringify(transcript).includes(key));
  console.log('PASS: live streaming, tool execution, JSON transcript resume, and secret exclusion.');
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : error));
  process.exitCode = 1;
}
