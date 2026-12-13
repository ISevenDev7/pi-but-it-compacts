import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAssistantMessageEventStream, getCurrentTools, getCurrentSystemPrompt, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

const shells = process.platform === 'win32' ? ['powershell', 'bash'] : ['bash'];
for (const shell of shells) test(`Pi loads the extension and replays reversible edits using ${shell}`, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-compact-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  });
  await modelRuntime.setRuntimeApiKey('openai', 'offline-test');
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
    noContextFiles: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [fileURLToPath(new URL('./adaptive-compact.ts', import.meta.url))],
  });
  await resourceLoader.reload();
  const loaded = resourceLoader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.flagValues.set('freehand', true);
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, sessionManager, modelRuntime, resourceLoader,
    model: modelRuntime.getModel('openai', 'gpt-4o'), tools: [shell, 'read', 'write', 'context_compaction'],
  });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: 'print', onError: e => errors.push(e) });
  const requests = [];
  session.agent.streamFunction = (model, context) => {
    const stream = createAssistantMessageEventStream();
    requests.push(structuredClone(context));
    const turn = requests.length;
    const listing = context.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'c2');
    const id = listing?.content[0].text.match(/^([0-9a-f]+) toolResult/m)?.[1];
    const command = [
      shell === 'powershell' ? "Write-Output ('long-' + 'output')" : "printf '%s%s' long- output",
      '# pi-context list',
      `# pi-context {"${id}":"summary"}`,
      `# pi-context {"${id}":true}`,
    ][turn - 1];
    const message = {
      role: 'assistant', timestamp: Date.now(), api: model.api, provider: model.provider, model: model.id,
      content: command ? [{ type: 'toolCall', id: 'c' + turn, name: shell, arguments: { command, timeout: 15 } }]
        : [{ type: 'text', text: 'done' }],
      stopReason: command ? 'toolUse' : 'stop',
      usage: { input: 300, output: 100, cacheRead: 700, cacheWrite: 0, totalTokens: 1100,
        cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
    };
    stream.push({ type: 'start', partial: { ...message, content: [] } });
    stream.push({ type: 'done', reason: message.stopReason, message });
    stream.end();
    return stream;
  };
  await session.prompt('Run the local test.');
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 5);
  for (const [index, request] of requests.entries()) {
    assert.deepEqual(getCurrentTools(request.messages).map(tool => tool.name), [shell]);
    assert.match(getCurrentSystemPrompt(request.messages), /# pi-context list/);
    assert.match(JSON.stringify(request.messages), new RegExp('Pi meter · turn ' + (index + 1)));
    assert.equal(JSON.stringify(request.messages).split('Pi meter').length, 2);
  }
  const output = index => requests[index].messages.find(m => m.toolCallId === 'c1').content[0].text;
  assert.match(output(1), /long-output/);
  assert.equal(output(3), '[pi-context] summary');
  assert.match(output(4), /long-output/);
  const entries = sessionManager.getBranch();
  assert.doesNotMatch(JSON.stringify(entries), /Pi meter · turn/);
  const original = entries.find(e => e.message?.toolCallId === 'c1');
  assert.ok(JSON.stringify(requests[1].messages).includes('outputs ' + original.id));
  assert.match(original.message.content[0].text, /long-output/);
  assert.equal(entries.filter(e => e.type === 'context_edit' && e.targetId === original.id).length, 2);
});
