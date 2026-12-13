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
    getActiveTools: () => ['bash', 'read'],
  });

  async function emit(name, event = {}) {
    return events.get(name)(event, ctx);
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

async function freehand(selectedTools = ['read', 'bash', 'context_compaction'], options = {}) {
  const s = setup({ freehand: true });
  const config = { selectedTools, sections: {}, contextFiles: [{ content: 'repo rules' }], ...options };
  await s.emit('session_start');
  await s.emit('before_agent_start', { systemPromptOptions: config });
  return { ...s, config };
}

const usage = { input: 300, output: 100, cacheRead: 700, cacheWrite: 0, totalTokens: 1100, cost: { total: 0.002 } };
const content = text => [{ type: 'text', text }];
function entry(id, message) {
  return { sourceEntry: { type: 'message', id, message }, messages: [message] };
}
function commandEvent(command, previous = []) {
  const message = { role: 'assistant', usage, content: [{ type: 'toolCall', name: 'bash', id: 'call', arguments: { command } }] };
  const result = { role: 'toolResult', toolName: 'bash', toolCallId: 'call', content: content('(no output)'), isError: false };
  return {
    outcome: 'completed', message, messageEntryId: 'current', toolResults: [result], toolResultEntryIds: ['receipt'],
    entries: [{ type: 'custom', customType: 'another-extension', data: {} }],
    context: { contextEntries: [...previous, entry('current', message), entry('receipt', result)] },
  };
}
const output = entry('log', { role: 'toolResult', toolName: 'bash', content: content('original log') });
const reply = entry('reply', { role: 'assistant', content: content('earlier reply') });

test('Freehand narrows enabled tools and respects prompts, project rules and no-tools sessions', async () => {
  const s = await freehand();
  assert.deepEqual(s.config.selectedTools, ['bash']);
  assert.match(s.config.customPrompt, /Bash/);
  assert.deepEqual(s.config.contextFiles, [{ content: 'repo rules' }]);
  const custom = await freehand(['edit', 'powershell'], { customPrompt: 'mine' });
  assert.deepEqual(custom.config.selectedTools, ['powershell']);
  assert.equal(custom.config.customPrompt, 'mine');
  assert.match(custom.config.sections.pi_context, /PowerShell/);
  const forced = await freehand(['bash'], { forceSystemPrompt: 'exact' });
  assert.deepEqual(forced.config.sections, {});
  assert.equal(forced.config.customPrompt, undefined);
  const disabled = await freehand([]);
  assert.deepEqual(disabled.config.selectedTools, []);
  assert.match(disabled.notifications[0][0], /requires an active/);
  assert.equal(await disabled.emit('context', { messages: [] }), undefined);
});

test('Freehand leaves manual compaction, overflow and a full window to Pi', async () => {
  const s = await freehand();
  await s.start(80_000);
  await s.finish(96_000);
  assert.equal(s.attempts.length, 0);
  const before = reason => s.emit('session_before_compact', { reason });
  assert.deepEqual(await before('threshold'), { cancel: true });
  assert.equal(await before('manual'), undefined);
  assert.equal(await before('overflow'), undefined);
  s.setTokens(100_000);
  assert.equal(await before('threshold'), undefined);
  s.setTokens(null);
  assert.equal(await before('threshold'), undefined);
  assert.equal(await setup().emit('session_before_compact', { reason: 'threshold' }), undefined);
});

test('a fresh model-facing meter includes totals and IDs without changing saved messages', async () => {
  const s = await freehand();
  s.setTokens(50_000);
  const messages = [{ role: 'user', content: 'hello' }];
  const meter = async () => (await s.emit('context', { messages })).messages.at(-1).content;
  assert.match(await meter(), /turn 1 .*50\.0%/);
  await s.emit('turn_end', commandEvent('echo hello'));
  assert.match(await meter(), /turn 2 .*1,100 tokens · 70% cached input · ~\$0\.0020 .*outputs receipt/);
  assert.equal(messages.length, 1);
  assert.equal(await setup({ 'usage-meter': true }).emit('context', { messages }), undefined);
});

test('context changes preserve prior drafts and tool pairings and restore the original', async () => {
  const s = await freehand();
  const event = commandEvent('# pi-context {"log":null,"reply":"brief"}', [output, reply]);
  const { entries } = await s.emit('turn_end', event);
  assert.deepEqual(entries[0], event.entries[0]);
  assert.deepEqual(entries.slice(1).map(e => e.targetId), ['log', 'reply', 'receipt']);
  assert.deepEqual(entries[1].replacement.content, content('[pi-context] (hidden)'));
  assert.deepEqual(entries[2].replacement.content, content('[pi-context] brief'));
  const edited = structuredClone(output);
  edited.messages = [{ ...edited.sourceEntry.message, ...entries[1].replacement }];
  const restored = await s.emit('turn_end', commandEvent('# pi-context {"log":true}', [edited]));
  assert.deepEqual(restored.entries[1].replacement.content, content('original log'));
  assert.deepEqual(output.messages[0].content, content('original log'));
});

test('user text, tool calls, protected outputs and stale IDs reject the whole edit batch', async () => {
  const s = await freehand();
  const examples = [
    entry('protected', { role: 'user', content: 'requirements' }),
    entry('protected', { role: 'assistant', content: [{ type: 'toolCall' }] }),
    entry('protected', { role: 'assistant', content: [{ type: 'thinking' }] }),
    entry('protected', { role: 'toolResult', toolName: 'read', content: content('file') }),
    { ...entry('protected', output.sourceEntry.message), messages: [] },
    { ...entry('protected', output.sourceEntry.message), messages: [{ ...output.sourceEntry.message, content: content('redacted') }] },
  ];
  for (const previous of [[], ...examples.map(e => [e])]) {
    const event = commandEvent('# pi-context {"log":null,"protected":null}', [output, ...previous]);
    const { entries } = await s.emit('turn_end', event);
    assert.deepEqual(entries.slice(1).map(e => e.targetId), ['receipt']);
    assert.match(entries.at(-1).replacement.content[0].text, /Nothing changed/);
  }
});

test('failed, aborted, multiline and malformed commands cannot change earlier messages', async () => {
  const s = await freehand();
  const event = commandEvent('# pi-context {"log":null}', [output]);
  for (const outcome of ['error', 'aborted']) assert.equal(await s.emit('turn_end', { ...event, outcome }), undefined);
  event.toolResults[0].isError = true;
  assert.equal(await s.emit('turn_end', event), undefined);
  const input = { command: '# pi-context list\necho other' };
  assert.equal((await s.emit('tool_call', { toolName: 'bash', input })).block, true);
  for (const bad of ['[1]', '{', '{"log":false}', '{"log":true}', '{"log":"' + 'x'.repeat(8200) + '"}']) {
    const result = await s.emit('turn_end', commandEvent('# pi-context ' + bad, [output]));
    assert.deepEqual(result.entries.slice(1).map(e => e.targetId), ['receipt']);
  }
  assert.equal(await s.emit('turn_end', commandEvent('echo "# pi-context list"')), undefined);
});

test('only marked, successful small image outputs become image blocks', async () => {
  const s = await freehand();
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=';
  const event = { toolName: 'bash', input: { command: '# pi-image\nbase64 icon.png' }, content: content(data) };
  assert.deepEqual((await s.emit('tool_result', event)).content, [{ type: 'image', mimeType: 'image/png', data }]);
  assert.equal(await s.emit('tool_result', { ...event, isError: true }), undefined);
  assert.equal(await s.emit('tool_result', { ...event, input: { command: 'base64 icon.png' } }), undefined);
  for (const bad of ['iVBORw0KGgo=', 'junk', data.repeat(600)]) {
    assert.equal((await s.emit('tool_result', { ...event, content: content(bad) })).isError, true);
  }
});
