// Dependency-free client lifecycle tests. Run: node --test worker/test/client.test.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../site/assets/site.js', import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const response = (body, ok = true) => ({ ok, json: async () => body });

function client({ api = 'https://inbox.example/', sitekey = 'site-key', renderError = false, removeError = false, resetError = false } = {}) {
  const listeners = {}, scripts = [], timers = new Map(), widgets = [], removed = [], resets = [], requests = [], network = [], closeEvents = [];
  let timerId = 0, readyCallback;
  const element = () => ({ value: '', textContent: '', hidden: false, disabled: false, connected: true });
  const dialog = {
    open: false, html: '', form: null,
    set innerHTML(html) {
      if (this.form) { this.form.connected = false; for (const node of Object.values(this.form.nodes)) node.connected = false; }
      this.html = html;
      const form = { ...element(), nodes: {}, querySelector(s) { return this.nodes[s] || null; } };
      for (const id of ['fx-v', 'fx-s', 'fx-n', 'fx-d', 'fx-e', 'fx-check', 'fx-err', 'fx-go', 'fx-x', 'fx-ts']) form.nodes['#' + id] = element();
      form.nodes['input[name=fx-i]:checked'] = { value: 'none' };
      form.nodes['#fx-err'].hidden = true;
      this.form = form;
    },
    querySelector(s) { return s === 'form' ? this.form : this.form?.querySelector(s); },
    showModal() { assert.equal(this.open, false); this.open = true; },
    close() { if (this.open) { this.open = false; closeEvents.push(() => this.onclose?.({})); } },
  };
  const toast = element();
  const document = {
    body: { dataset: { api, turnstile: sitekey } },
    head: { appendChild(s) { scripts.push(s); } },
    createElement(tag) { assert.equal(tag, 'script'); return { remove() { this.removed = true; } }; },
    querySelector(s) { return s === '#fixbox' ? dialog : s === '#toast' ? toast : null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { listeners[type] = fn; },
  };
  const turnstile = {
    ready(fn) {
      if (scripts.at(-1).async || scripts.at(-1).defer) throw new Error('Remove async/defer before using turnstile.ready().');
      readyCallback = fn;
    },
    render(container, options) {
      assert.equal(typeof container, 'object', 'render into the captured form element, not a reusable selector');
      if (renderError) throw new Error('render failed');
      const id = widgets.length;
      widgets.push({ id, container, options }); return id;
    },
    remove(id) { removed.push({ id, connected: widgets[id].container.connected }); if (removeError) throw new Error('remove failed'); },
    reset(id) { resets.push(id); if (resetError) throw new Error('reset failed'); },
  };
  const window = {};
  vm.runInNewContext(source, {
    document, window,
    setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    fetch(url, init) { requests.push({ url, init, body: JSON.parse(init.body) }); return network.length ? network.shift() : Promise.resolve(response({ ok: true, visibility: 'public' })); },
  }, { filename: 'site.js' });
  const c = {
    dialog, toast, scripts, widgets, removed, resets, requests, network, turnstile,
    node(s, form = dialog.form) { return form.querySelector(s); },
    open(extra = {}) { const button = { dataset: { tab: 'Sales', id: 'SALE-1', field: 'city', label: 'City', old: 'Old city', ...extra } }; listeners.click({ target: { closest: s => s === 'button.fix' ? button : null } }); return dialog.form; },
    load() { window.turnstile = turnstile; scripts.at(-1).onload(); },
    async ready() { readyCallback(); await flush(); },
    async boot() { c.open(); c.load(); await c.ready(); },
    token(value = 'valid-token', widget = widgets.at(-1)) { widget.options.callback(value); },
    valid(form = dialog.form) { c.node('#fx-v', form).value = 'New city'; c.node('#fx-s', form).value = 'https://source.example/record'; },
    submit(form = dialog.form) { return form.onsubmit({ preventDefault() {} }); },
    cancel() { c.node('#fx-x').onclick(); },
    escape() { dialog.oncancel(); dialog.close(); },
    flushClose() { closeEvents.splice(0).forEach(fn => fn()); },
    expireTimers(delay) { for (const [id, timer] of [...timers]) if (timer.delay === delay) { timers.delete(id); timer.fn(); } },
  };
  return c;
}

test('the lazy script supports the real Turnstile.ready async/defer restriction', async () => {
  const c = client(); c.open();
  assert.equal(c.scripts[0].async, false);
  assert.notEqual(c.scripts[0].defer, true);
  c.load(); await c.ready();
  assert.equal(c.widgets.length, 1);
  assert.match(c.node('#fx-check').textContent, /Complete/);
});

test('loads lazily, waits for Turnstile.ready rather than script.onload, and blocks early submission', async () => {
  const c = client(); assert.equal(c.scripts.length, 0);
  c.open(); c.valid();
  assert.match(c.node('#fx-check').textContent, /Loading/);
  assert.equal(c.node('#fx-go').disabled, true);
  c.load(); await flush();
  assert.equal(c.widgets.length, 0);
  await c.submit(); assert.equal(c.requests.length, 0);
  await c.ready(); assert.equal(c.widgets.length, 1);
  assert.match(c.node('#fx-check').textContent, /Complete/);
  assert.equal(c.node('#fx-go').disabled, true);
  c.token(); assert.equal(c.node('#fx-go').disabled, false);
});

test('script load failure is visible and reopening retries instead of caching rejection', async () => {
  const c = client(); c.open(); c.scripts[0].onerror(); await flush();
  assert.match(c.node('#fx-check').textContent, /could not load.*reopen/i);
  assert.equal(c.node('#fx-go').disabled, true); assert.equal(c.scripts[0].removed, true);
  c.cancel(); c.open(); assert.equal(c.scripts.length, 2);
  c.load(); await c.ready(); c.token(); assert.equal(c.node('#fx-go').disabled, false);
});

test('loading timeout is visible and a late ready callback cannot render a stale form', async () => {
  const c = client(); c.open(); c.load();
  c.expireTimers(15000); await flush();
  assert.match(c.node('#fx-check').textContent, /could not load/i);
  await c.ready(); assert.equal(c.widgets.length, 0);
  c.open(); assert.equal(c.scripts.length, 2);
});

test('render exceptions are visible and cannot permit submission', async () => {
  const c = client({ renderError: true }); await c.boot(); c.valid();
  assert.match(c.node('#fx-check').textContent, /could not load/i);
  await c.submit(); assert.equal(c.requests.length, 0); assert.equal(c.node('#fx-go').disabled, true);
});

test('closing while loading does not render; reopening shares the pending script but renders only once', async () => {
  const c = client(); c.open(); c.load(); c.cancel(); c.open();
  assert.equal(c.scripts.length, 1);
  await c.ready(); assert.equal(c.widgets.length, 1);
  assert.equal(c.widgets[0].container, c.node('#fx-ts'));
});

test('closing while loading without reopening never creates a widget', async () => {
  const c = client(); c.open(); c.load(); c.cancel(); await c.ready();
  assert.equal(c.widgets.length, 0);
});

test('replacing an open form removes widget zero before detaching it and ignores old callbacks', async () => {
  const c = client(); await c.boot(); const old = c.widgets[0]; c.token();
  c.open({ id: 'SALE-2' }); await flush();
  assert.deepEqual(c.removed, [{ id: 0, connected: true }]);
  assert.equal(c.widgets.length, 2);
  old.options.callback('stale-token'); old.options['error-callback']();
  assert.equal(c.node('#fx-go').disabled, true);
  assert.match(c.node('#fx-check').textContent, /Complete/);
  c.valid(); await c.submit(); assert.equal(c.requests.length, 0);
});

test('Cancel, Escape and external close clean up once, even if widget removal throws', async () => {
  for (const method of ['cancel', 'escape', 'external']) {
    const c = client({ removeError: true }); await c.boot();
    if (method === 'external') c.dialog.close(); else c[method]();
    c.flushClose();
    assert.equal(c.dialog.open, false); assert.equal(c.removed.length, 1);
    c.widgets[0].options.callback('stale');
    assert.equal(c.requests.length, 0);
  }
});

test('a queued close event from the previous session does not remove the reopened widget', async () => {
  const c = client(); await c.boot(); c.cancel(); c.open(); await flush();
  c.flushClose(); assert.equal(c.widgets.length, 2); assert.equal(c.removed.length, 1);
  c.token(); assert.equal(c.node('#fx-go').disabled, false);
});

test('expiry, timeout and widget errors revoke tokens, show status, and prevent bot bypass', async () => {
  const c = client(); await c.boot(); c.valid();
  for (const [callback, message] of [['expired-callback', /expired/], ['timeout-callback', /timed out/], ['error-callback', /failed/]]) {
    c.token(); c.widgets[0].options[callback]();
    assert.match(c.node('#fx-check').textContent, message);
    assert.equal(c.node('#fx-go').disabled, true);
    await c.submit(); assert.equal(c.requests.length, 0);
  }
});

test('an API without a site key fails closed; an unconnected preview sends nothing', async () => {
  const c = client({ sitekey: '' }); c.open(); c.valid();
  assert.match(c.node('#fx-check').textContent, /not configured/);
  await c.submit(); assert.equal(c.requests.length, 0); assert.equal(c.scripts.length, 0);
  const preview = client({ api: '' }); preview.open(); preview.valid(); await preview.submit();
  assert.equal(preview.requests.length, 0); assert.equal(preview.scripts.length, 0);
  assert.match(preview.toast.textContent, /Nothing was sent/);
});

test('successful anonymous submission sends the token once, cleans up, and describes publication delay', async () => {
  const c = client(); await c.boot(); c.valid(); c.token();
  assert.match(c.dialog.html, /shown as "Anonymous"/);
  assert.match(c.dialog.html, /Email \(optional, never shown/);
  await c.submit();
  assert.equal(c.requests.length, 1); assert.equal(c.requests[0].url, 'https://inbox.example/claim');
  assert.equal(c.requests[0].body.turnstile_token, 'valid-token');
  assert.equal(c.requests[0].body.email, ''); assert.equal(c.requests[0].body.display, '');
  assert.equal('contributor_display' in c.requests[0].body, false);
  assert.equal(c.dialog.open, false); assert.equal(c.removed.length, 1);
  assert.match(c.toast.textContent, /after the next site update/);
  assert.match(c.toast.textContent, /editor before changing the record/);
  assert.doesNotMatch(c.toast.textContent, /It is listed/);
});

test('held receipts retain review wording and contact-storage warnings', async () => {
  const c = client(); await c.boot(); c.valid(); c.token();
  c.network.push(Promise.resolve(response({ ok: true, visibility: 'held', note: 'We could not store your email.' })));
  await c.submit();
  assert.match(c.toast.textContent, /editor must review it before it can appear/i);
  assert.match(c.toast.textContent, /could not store your email/);
});

test('failed server responses require a fresh bot token and keep the draft and visible error', async () => {
  const c = client(); await c.boot(); c.valid(); c.token();
  c.network.push(Promise.resolve(response({ ok: false, error: 'Bot check failed.' }, false)));
  await c.submit();
  assert.equal(c.node('#fx-v').value, 'New city');
  assert.equal(c.node('#fx-err').hidden, false); assert.match(c.node('#fx-err').textContent, /Bot check failed/);
  assert.deepEqual(c.resets, [0]); assert.equal(c.node('#fx-go').disabled, true);
  await c.submit(); assert.equal(c.requests.length, 1);
  c.token('fresh-token'); await c.submit();
  assert.equal(c.requests[1].body.turnstile_token, 'fresh-token');
});

test('network and response parsing failures revoke consumed tokens and explain uncertain receipt', async () => {
  for (const failure of ['network', 'json']) {
    const c = client(); await c.boot(); c.valid(); c.token();
    c.network.push(failure === 'network' ? Promise.reject(new Error('offline')) : Promise.resolve({ ok: true, json: async () => { throw new Error('invalid json'); } }));
    await c.submit();
    assert.match(c.node('#fx-err').textContent, /Could not confirm receipt.*duplicate/);
    assert.equal(c.node('#fx-go').disabled, true); assert.deepEqual(c.resets, [0]);
    await c.submit(); assert.equal(c.requests.length, 1);
  }
});

test('reset failures stay blocked and visibly offer reopening', async () => {
  const c = client({ resetError: true }); await c.boot(); c.valid(); c.token();
  c.network.push(Promise.resolve(response({ ok: false, error: 'Try later.' }, false)));
  await c.submit(); assert.equal(c.node('#fx-go').disabled, true);
  assert.match(c.node('#fx-check').textContent, /unavailable.*reopen/);
});

test('double submission sends once and a stale successful response cannot close a newer dialog', async () => {
  const c = client(); await c.boot(); c.valid(); c.token();
  const pending = deferred(); c.network.push(pending.promise);
  const sending = c.submit(); await c.submit(); assert.equal(c.requests.length, 1);
  c.cancel(); c.open({ id: 'SALE-2' }); await flush(); c.token('second-token');
  pending.resolve(response({ ok: true, visibility: 'public' })); await sending;
  assert.equal(c.dialog.open, true); assert.equal(c.node('#fx-go').disabled, false);
  assert.equal(c.removed.length, 1); assert.equal(c.toast.textContent, '');
});

test('a stale failed response cannot reset the newer widget or overwrite its status', async () => {
  const c = client(); await c.boot(); c.valid(); c.token();
  const pending = deferred(); c.network.push(pending.promise);
  const sending = c.submit(); c.cancel(); c.open(); await flush(); c.token('second-token');
  pending.reject(new Error('offline')); await sending;
  assert.equal(c.node('#fx-go').disabled, false); assert.equal(c.node('#fx-err').hidden, true);
  assert.equal(c.resets.length, 0); assert.match(c.node('#fx-check').textContent, /complete/);
});
