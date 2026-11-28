import { afterEach, describe, expect, it, vi } from 'vitest';
import { dosAdapter, resetDosAssetCache } from './adapter';
import { DOS_ASSETS, dosDescriptor } from './descriptor';
import { DOS_HOST_PATH } from './host-manifest';
import { createLaunchProfile } from '../../profiles/launch-profile';
import { inspectedFixture } from '../../../tests/fixtures/planner-fixtures';
import { mzFixture, peFixture } from '../../../tests/fixtures/probe-fixtures';
import { compatibilityPlanner } from '../../planner/compatibility-planner';
import { blobArtifact } from '../../packages/virtual-package';
import type { SessionEvent } from '../../domain/contracts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetDosAssetCache();
});

function copyBytes(source: Uint8Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(source.byteLength);
  bytes.set(source);
  return bytes;
}
function reply(body: Uint8Array, headers: HeadersInit = {}, status = 200) {
  const bytes = copyBytes(body);
  return new Response(bytes, { status, headers: { 'content-length': String(bytes.byteLength), ...headers } });
}
async function input() {
  const { pkg, inspection } = await inspectedFixture(mzFixture(), 'MEM.EXE');
  const plan = compatibilityPlanner.plan(pkg, inspection, [dosDescriptor]);
  return { pkg, profile: createLaunchProfile(pkg, plan, dosDescriptor) };
}

describe('pinned DOS runtime asset staging (no guest execution)', () => {
  it('fetches only the audited engine files from same-origin, non-credentialed URLs', async () => {
    const { pkg, profile } = await input();
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
      expect(url).toMatch(new RegExp(`^${import.meta.env.BASE_URL}runtimes/js-dos/8\\.5\\.3/(emulators\\.js|wdosbox\\.js|wdosbox\\.wasm)$`));
      return reply(new Uint8Array(64));
    });
    vi.stubGlobal('fetch', fetch);
    await expect(dosAdapter.prepare(pkg, profile, new AbortController().signal)).rejects.toMatchObject({ code: 'RUNTIME_ASSETS' });
    expect([...fetch.mock.calls.map(([url]) => url)].sort()).toEqual([
      `${import.meta.env.BASE_URL}runtimes/js-dos/8.5.3/emulators.js`,
      `${import.meta.env.BASE_URL}runtimes/js-dos/8.5.3/wdosbox.js`,
      `${import.meta.env.BASE_URL}runtimes/js-dos/8.5.3/wdosbox.wasm`,
    ]);
  });
  it.each([500, 404])('maps HTTP %s to RUNTIME_ASSETS without leaking response text', async status => {
    const { pkg, profile } = await input();
    vi.stubGlobal('fetch', vi.fn(async () => reply(new TextEncoder().encode('PRIVATE_ENGINE_PATH'), {}, status)));
    await expect(dosAdapter.prepare(pkg, profile, new AbortController().signal)).rejects.toMatchObject({
      code: 'RUNTIME_ASSETS', message: expect.not.stringMatching(/PRIVATE/),
    });
  });
  it('rejects a dishonest Content-Length without treating it as an installed engine', async () => {
    const { pkg, profile } = await input();
    vi.stubGlobal('fetch', vi.fn(async () => reply(new Uint8Array(64), { 'content-length': String(2 * 1024 * 1024 + 1) })));
    await expect(dosAdapter.prepare(pkg, profile, new AbortController().signal)).rejects.toMatchObject({ code: 'RUNTIME_ASSETS' });
  });
  it('does not wrap an aborted prepare as RUNTIME_ASSETS', async () => {
    const { pkg, profile } = await input();
    const controller = new AbortController(); controller.abort();
    vi.stubGlobal('fetch', vi.fn(async () => { throw controller.signal.reason; }));
    await expect(dosAdapter.prepare(pkg, profile, controller.signal)).rejects.toThrow(controller.signal.reason);
  });
  it('rejects a mismatched build or oversize guest memory before any fetch', async () => {
    const { pkg, profile } = await input();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(dosAdapter.prepare(pkg, { ...profile, runtimeBuildId: 'wrong-build' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RUNTIME_MISMATCH' });
    await expect(dosAdapter.prepare(pkg, { ...profile, limits: { ...profile.limits, guestMemoryMiB: 128 } }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RUNTIME_MISMATCH' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('stops on a short bounded read and never concatenates package bytes into a second ZIP', async () => {
    const { pkg, profile } = await input();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const file = pkg.files[0]!;
    const lengths: number[] = [];
    const short = { ...pkg, files: [{ ...file, read: async () => new Uint8Array(1) }] };
    await expect(dosAdapter.prepare(short, profile, new AbortController().signal)).rejects.toMatchObject({ code: 'READ_FAILED' });
    expect(fetch).not.toHaveBeenCalled();
    const observed = { ...pkg, files: [{ ...file, size: 70_000, async read(_offset: number, length: number) {
      lengths.push(length); return new Uint8Array(length);
    } }] };
    vi.stubGlobal('fetch', vi.fn(async () => reply(new Uint8Array(64))));
    await expect(dosAdapter.prepare(observed, profile, new AbortController().signal)).rejects.toMatchObject({ code: 'RUNTIME_ASSETS' });
    expect(lengths.every(length => length <= 65536)).toBe(true);
    expect(lengths.reduce((sum, length) => sum + length, 0)).toBe(70_000);
  });
  it('treats only DOS MZ/COM headers as launch candidates and never PE or a missing entrypoint', async () => {
    const mz = await inspectedFixture(mzFixture(), 'MEM.EXE');
    expect(dosAdapter.probe(mz.pkg, mz.inspection)).toMatchObject({
      candidate: true,
      reasons: [expect.stringMatching(/experimental/)],
    });
    const pe = await inspectedFixture(peFixture(), 'WIN.EXE');
    expect(dosAdapter.probe(pe.pkg, pe.inspection).candidate).toBe(false);
    expect(dosAdapter.probe({ ...mz.pkg, entrypoint: '' }, mz.inspection).candidate).toBe(false);
    const com = await inspectedFixture(new Uint8Array(20), 'raw.com');
    expect(com.inspection.get('raw.com')).toMatchObject({ format: 'dos-com-ambiguous' });
    expect(dosAdapter.probe(com.pkg, com.inspection).candidate).toBe(true);
  });
});

function hexBuffer(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes.buffer;
}
async function prepareSession() {
  const { pkg, profile } = await input();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => reply(new TextEncoder().encode(String(url).split('/').at(-1)!))));
  vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (_algo, data) => {
    const name = new TextDecoder().decode(data);
    const hash = DOS_ASSETS[name as keyof typeof DOS_ASSETS];
    expect(hash).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
    return hexBuffer(hash);
  });
  return dosAdapter.prepare(pkg, profile, new AbortController().signal);
}
function fakeFrame() {
  const attrs = new Map<string, string>();
  const contentWindow = { postMessage: vi.fn() };
  return {
    title: '', className: '', referrerPolicy: '', src: '',
    onload: undefined as undefined | (() => void),
    contentWindow, setAttribute: vi.fn((name: string, value: string) => { attrs.set(name, value); }),
    getAttribute: (name: string) => attrs.get(name), focus: vi.fn(), remove: vi.fn(),
  };
}
function portInbox(port: MessagePort) {
  const pending: MessageEvent[] = [];
  const waiters: Array<(event: MessageEvent) => void> = [];
  port.onmessage = event => {
    const waiter = waiters.shift();
    if (waiter) waiter(event); else pending.push(event);
  };
  return {
    next() {
      const queued = pending.shift();
      return queued ? Promise.resolve(queued) : new Promise<MessageEvent>(resolve => waiters.push(resolve));
    },
  };
}
async function connect(frame: ReturnType<typeof fakeFrame>) {
  if (frame.contentWindow.postMessage.mock.calls.length === 0) frame.onload?.();
  const host = frame.contentWindow.postMessage.mock.calls.at(-1)?.[2]?.[0] as MessagePort;
  host.start();
  const inbox = portInbox(host);
  host.postMessage({ type: 'connected' });
  return { host, inbox, start: await inbox.next() };
}
async function runningSession(signal = new AbortController().signal) {
  const prepared = await prepareSession();
  const frame = fakeFrame();
  const viewport = { replaceChildren: vi.fn() };
  vi.stubGlobal('document', { createElement: () => frame });
  vi.stubGlobal('requestAnimationFrame', (cb: (time: number) => void) => { cb(0); return 1; });
  const launched = dosAdapter.launch(prepared, viewport as unknown as HTMLElement, signal);
  const { host, inbox, start } = await connect(frame);
  host.postMessage({ type: 'running' });
  return { session: await launched, frame, viewport, host, inbox, start, prepared };
}

describe('DOS iframe handshake (no guest execution)', () => {
  it('rejects an unstaged session before creating a frame', async () => {
    const createElement = vi.fn();
    vi.stubGlobal('document', { createElement });
    await expect(dosAdapter.launch({ id: 'forged', dispose: async () => {} }, { replaceChildren: vi.fn() } as unknown as HTMLElement, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RUNTIME_FAILED' });
    expect(createElement).not.toHaveBeenCalled();
  });
  it('opens an opaque sandboxed host frame and hands over a dedicated MessagePort', async () => {
    const prepared = await prepareSession();
    const frame = fakeFrame();
    const viewport = { replaceChildren: vi.fn() };
    vi.stubGlobal('document', { createElement: () => frame });
    const launched = dosAdapter.launch(prepared, viewport as unknown as HTMLElement, new AbortController().signal);
    expect(viewport.replaceChildren).toHaveBeenCalledWith(frame);
    expect(frame.title).toBe('DOS program framebuffer');
    expect(frame.src).toBe(`${import.meta.env.BASE_URL}${DOS_HOST_PATH}`);
    expect(frame.referrerPolicy).toBe('no-referrer');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-pointer-lock');
    expect(frame.getAttribute('sandbox')).not.toMatch(/same-origin/);
    expect(frame.getAttribute('allow')).toMatch(/clipboard-write 'none'/);
    const { host, start } = await connect(frame);
    expect(frame.contentWindow.postMessage).toHaveBeenCalledWith('phantom-dos-connect', '*', [expect.any(MessagePort)]);
    expect(start.data).toMatchObject({ type: 'start' });
    expect(Object.keys((start.data as { payload: { assets: Record<string, ArrayBuffer> } }).payload.assets).sort())
      .toEqual(['emulators.js', 'wdosbox.js', 'wdosbox.wasm']);
    host.postMessage({ type: 'running' });
    await expect(launched).resolves.toMatchObject({ id: prepared.id });
    await expect(dosAdapter.launch(prepared, viewport as unknown as HTMLElement, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RUNTIME_FAILED' });
  });
  it.each([
    ['a second connected message', async (host: MessagePort) => { host.postMessage({ type: 'connected' }); }],
    ['a malformed host envelope', async (host: MessagePort) => { host.postMessage({ type: 'connected', extra: true }); }],
    ['a guest error before running', async (host: MessagePort) => { host.postMessage({ type: 'error' }); }],
    ['stopped before running', async (host: MessagePort) => { host.postMessage({ type: 'stopped' }); }],
  ] as const)('fails launch on %s', async (_label, act) => {
    const prepared = await prepareSession();
    const frame = fakeFrame();
    vi.stubGlobal('document', { createElement: () => frame });
    const launched = dosAdapter.launch(prepared, { replaceChildren: vi.fn() } as unknown as HTMLElement, new AbortController().signal);
    const { host } = await connect(frame);
    const rejected = expect(launched).rejects.toMatchObject({ code: 'RUNTIME_FAILED' });
    await act(host);
    await rejected;
    expect(frame.remove).toHaveBeenCalledOnce();
  });
  it('rejects a second iframe load as a handshake failure', async () => {
    const prepared = await prepareSession();
    const frame = fakeFrame();
    vi.stubGlobal('document', { createElement: () => frame });
    const launched = dosAdapter.launch(prepared, { replaceChildren: vi.fn() } as unknown as HTMLElement, new AbortController().signal);
    frame.onload?.();
    const rejected = expect(launched).rejects.toMatchObject({ code: 'RUNTIME_FAILED' });
    frame.onload?.();
    await rejected;
  });
  it('does not wrap an aborted launch as a successful session', async () => {
    const prepared = await prepareSession();
    const frame = fakeFrame();
    const controller = new AbortController();
    vi.stubGlobal('document', { createElement: () => frame });
    const launched = dosAdapter.launch(prepared, { replaceChildren: vi.fn() } as unknown as HTMLElement, controller.signal);
    const rejected = expect(launched).rejects.toMatchObject({ code: 'RUNTIME_FAILED' });
    controller.abort();
    await rejected;
    expect(frame.remove).toHaveBeenCalledOnce();
  });
  it('times out a host that never becomes running', async () => {
    vi.useFakeTimers();
    const prepared = await prepareSession();
    const frame = fakeFrame();
    vi.stubGlobal('document', { createElement: () => frame });
    const launched = dosAdapter.launch(prepared, { replaceChildren: vi.fn() } as unknown as HTMLElement, new AbortController().signal);
    frame.onload?.();
    const rejected = expect(launched).rejects.toMatchObject({ code: 'RUNTIME_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(frame.remove).toHaveBeenCalledOnce();
  });
  it('validates guest transfers, export paths and in-flight limits without trusting extra payload text', async () => {
    const { session, host, inbox, frame } = await runningSession();
    const events: SessionEvent[] = [];
    const sawEvents = new Promise<void>(resolve => {
      session.onEvent(event => { events.push(event); if (events.length === 2) resolve(); });
    });
    host.postMessage({ type: 'input', focused: true });
    host.postMessage({ type: 'metrics', frames: 2, audioSamples: 0, audioPeak: 0.25, keyEvents: 1, mouseEvents: 0 });
    await sawEvents;
    expect(events).toEqual([
      { type: 'input', focused: true },
      { type: 'metrics', frames: 2, audioSamples: 0, audioPeak: 0.25, keyEvents: 1, mouseEvents: 0 },
    ]);
    const listed = session.listFiles(new AbortController().signal);
    expect((await inbox.next()).data).toMatchObject({ type: 'files', id: 1 });
    host.postMessage({ type: 'reply', id: 1, value: [{ path: 'NOTE.TXT', size: 4 }] });
    await expect(listed).resolves.toEqual([{ path: 'NOTE.TXT', size: 4 }]);
    await expect(session.exportFiles(['../ESCAPE.TXT'], new AbortController().signal)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(session.exportFiles(['A.TXT', 'B.TXT'], new AbortController().signal)).rejects.toMatchObject({ code: 'DOS_SETTINGS' });
    const exported = session.exportFiles(['NOTE.TXT'], new AbortController().signal);
    expect((await inbox.next()).data).toMatchObject({ type: 'read', id: 2, path: 'NOTE.TXT' });
    host.postMessage({ type: 'reply', id: 2, value: new Uint8Array([1, 2, 3, 4]) });
    const artifacts = await exported;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]!.path).toBe('NOTE.TXT');
    expect(new Uint8Array(await artifacts[0]!.blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    const imported = session.importFiles([blobArtifact({ path: 'NEW.TXT', blob: new Blob(['ok']), lastModified: 0 }, 'workspace')], new AbortController().signal);
    expect((await inbox.next()).data).toMatchObject({ type: 'files', id: 3 });
    host.postMessage({ type: 'reply', id: 3, value: [] });
    expect((await inbox.next()).data).toMatchObject({ type: 'write', id: 4, path: 'NEW.TXT' });
    host.postMessage({ type: 'reply', id: 4, value: undefined });
    await imported;
    session.focusInput();
    expect(frame.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect((await inbox.next()).data).toEqual({ type: 'focus' });
    session.releaseInput();
    expect((await inbox.next()).data).toEqual({ type: 'release' });
    const blocked = Array.from({ length: 4 }, () => session.listFiles(new AbortController().signal));
    await expect(session.listFiles(new AbortController().signal)).rejects.toMatchObject({ code: 'TRANSFER_FAILED' });
    host.postMessage({ type: 'reply', id: 5, error: true });
    await expect(blocked[0]).rejects.toMatchObject({ code: 'TRANSFER_FAILED', message: expect.not.stringMatching(/PRIVATE/) });
  });
  it('stops a running session even if the guest never replies', async () => {
    const { session, inbox, frame } = await runningSession();
    vi.useFakeTimers();
    const stopped = session.stop();
    expect((await inbox.next()).data).toEqual({ type: 'stop' });
    await vi.advanceTimersByTimeAsync(1500);
    await stopped;
    expect(frame.remove).toHaveBeenCalledOnce();
  });
});
