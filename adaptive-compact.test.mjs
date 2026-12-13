import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const schemaStub = 'export const Type = new Proxy({}, { get: () => (...args) => args });';
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === 'typebox' ? `data:text/javascript,${encodeURIComponent(schemaStub)}` : specifier, context);
  },
});
const { default: adaptiveCompact } = await import('./adaptive-compact.ts');
hook.deregister();

function setup(flags = {}) {
  const events = new Map();
  const attempts = [];
  const notifications = [];
  const meters = [];
  const flagDefaults = new Map();
  let tool;
  let tokens;
  let contextWindow = 100_000;
  const ctx = {
    mode: 'tui',
    hasUI: true,
    ui: {
      notify: (...args) => notifications.push(args),
      setStatus: (_key, value) => meters.push(value),
    },
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens, contextWindow, percent: tokens == null ? null : tokens / contextWindow * 100 }),
    compact: (options) => attempts.push(options),
  };
  adaptiveCompact({
    on: (event, handler) => events.set(event, handler),
    registerTool: (definition) => { tool = definition; },
    registerFlag: (name, options) => flagDefaults.set(name, options.default),
    getFlag: (name) => flags[name] ?? flagDefaults.get(name),
  });

  async function emit(name, event = {}) {
    await events.get(name)(event, ctx);
  }
  return {
    ctx,
    attempts,
    notifications,
    meters,
    emit,
    setWindow: (value) => { contextWindow = value; },
    setTokens: (value) => { tokens = value; },
    async start(value) { tokens = value; await emit('agent_start'); },
    async finish(value, event) { tokens = value; await emit('agent_settled', event); },
    async tool(action, focus) {
      return (await tool.execute('', { action, focus }, undefined, undefined, ctx)).content[0].text;
    },
  };
}

test('rapid growth increases the context reserve', async () => {
  const s = setup();
  await s.start(84_000);
  await s.finish(89_999);
  assert.equal(s.attempts.length, 1, 'recent growth increases reserve to 12%');
});

test('slow growth keeps the default 90% threshold', async () => {
  const s = setup();
  await s.start(84_000);
  await s.finish(85_000);
  assert.equal(s.attempts.length, 0, 'slow growth waits until 90%');
  await s.start(89_000);
  await s.finish(90_000);
  assert.equal(s.attempts.length, 1, 'minimum reserve triggers at 90%');
});

test('the reserve scales with the window and is capped at 25%', async () => {
  const s = setup();
  s.setWindow(200_000);
  await s.start(20_000);
  await s.finish(149_999);
  assert.equal(s.attempts.length, 0, 'maximum reserve never triggers below 75%');
  await s.start(149_999);
  await s.finish(150_000);
  assert.equal(s.attempts.length, 1);
});

test('a model request starts after settlement and preserves its focus', async () => {
  const s = setup();
  await s.start(59_000);
  assert.match(await s.tool('status'), /59\.0%/);
  assert.match(await s.tool('request'), /available at 60%/);
  s.setTokens(62_000);
  assert.match(await s.tool('request', 'Keep error E123.'), /queued/);
  assert.match(await s.tool('request', 'Do not replace the first focus.'), /already queued/);
  assert.equal(s.attempts.length, 0, 'request must not interrupt current reply');
  await s.finish(63_000);
  assert.match(s.attempts[0].customInstructions, /Keep error E123\./);
  assert.doesNotMatch(s.attempts[0].customInstructions, /replace the first focus/);
  await s.emit('session_compact', { compactionEntry: {} });
  s.attempts[0].onComplete();
  await s.start(89_000);
  await s.finish(94_000);
  assert.equal(s.attempts.length, 1, 'one completed run cooldown after success');
  await s.start(94_000);
  await s.finish(95_000);
  assert.equal(s.attempts.length, 2, 'automatic policy re-arms after cooldown');
});

test('abort discards the pending request', async () => {
  const s = setup();
  await s.start(60_000);
  await s.tool('request');
  await s.finish(62_000, { aborted: true });
  await s.start(62_000);
  await s.finish(64_000);
  assert.equal(s.attempts.length, 0, 'an aborted run discards its request');
});

test('native compaction clears pending requests', async () => {
  const s = setup();
  await s.start(62_000);
  await s.tool('request');
  await s.emit('session_compact', { compactionEntry: {} });
  await s.finish(66_000);
  assert.equal(s.attempts.length, 0, 'native compaction clears requests');
});

test('failed compactions back off before a later retry', async () => {
  const s = setup();
  await s.start(90_000);
  await s.finish(91_000);
  s.attempts[0].onError(new Error('test failure'));
  assert.match(s.notifications.at(-1)[0], /test failure/);
  await s.start(91_000);
  await s.finish(92_000);
  assert.equal(s.attempts.length, 1, 'cooldown after failed attempts');
  await s.start(92_000);
  await s.finish(93_000);
  assert.equal(s.attempts.length, 2, 'can retry after cooldown');
});

test('headless runs do not schedule compaction', async () => {
  const s = setup();
  s.ctx.mode = 'print';
  await s.start(96_000);
  assert.match(await s.tool('request'), /interactive Pi/);
  await s.finish(97_000);
  assert.equal(s.attempts.length, 0);
});

test('pending messages and unknown context usage defer compaction', async () => {
  const s = setup();
  s.ctx.hasPendingMessages = () => true;
  await s.start(96_000);
  await s.finish(97_000);
  assert.equal(s.attempts.length, 0);
  s.ctx.hasPendingMessages = () => false;
  await s.start(96_000);
  await s.finish(null);
  assert.equal(s.attempts.length, 0);
});

test('short prompts are opt-in and preserve project instructions and explicit prompts', async () => {
  const config = { selectedTools: ['powershell'], contextFiles: [{ content: 'Project rules' }] };
  await setup().emit('before_agent_start', { systemPromptOptions: config });
  assert.equal(config.customPrompt, undefined);

  const s = setup({ 'minimal-prompt': true });
  await s.emit('before_agent_start', { systemPromptOptions: config });
  assert.match(config.customPrompt, /runs PowerShell/);
  assert.deepEqual(config.contextFiles, [{ content: 'Project rules' }]);
  const custom = { ...config, customPrompt: 'Keep my own prompt' };
  await s.emit('before_agent_start', { systemPromptOptions: custom });
  assert.equal(custom.customPrompt, 'Keep my own prompt');
});

test('the usage meter records model and compaction usage and resets on session start', async () => {
  const s = setup({ 'usage-meter': true });
  s.setTokens(50_000);
  await s.emit('session_start');
  const usage = { input: 300, output: 100, cacheRead: 700, cacheWrite: 0, totalTokens: 1100, cost: { total: 0.0021 } };
  await s.emit('turn_end', { message: { role: 'assistant', usage } });
  assert.match(s.meters.at(-1), /context 50\.0% · 1,100 tokens · 70% cached input · ~\$0\.0021 · \d+s/);
  assert.match(await s.tool('status'), /1,100 tokens/);
  s.setTokens(null);
  await s.emit('session_compact', { compactionEntry: { usage } });
  assert.match(s.meters.at(-1), /context pending · 2,200 tokens/);
  await s.emit('session_start');
  assert.match(s.meters.at(-1), /context pending · 0 tokens/);
});
