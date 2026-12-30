'use strict';
// httpsGet 在响应断流时必须 reject 且只收尾一次。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');

const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const source = daemon.match(/function httpsGet\(url, timeoutMs\) \{[\s\S]*?\n\}/);
assert.ok(source, 'daemon 必须保留 httpsGet 实现');

function harness() {
  const request = new PassThrough();
  request.setTimeout = () => {};
  request.destroy = () => {};
  let response = null;
  const sandbox = {
    Buffer, DAEMON_VERSION: 'test', UPDATE_REQ_TIMEOUT: 1000,
    require: () => ({
      get(url, options, callback) {
        response = new PassThrough();
        response.statusCode = 200;
        response.headers = { ok: '1' };
        process.nextTick(() => callback(response));
        return request;
      },
    }),
  };
  vm.createContext(sandbox);
  vm.runInContext(source[0] + '\nthis.get = httpsGet;', sandbox);
  return {
    request,
    ready: () => new Promise((resolve) => process.nextTick(resolve)),
    response: () => response,
    start: () => sandbox.get('https://example.com/release'),
  };
}

function guard(promise, ms = 1000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('httpsGet 未 settle')), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

test('httpsGet 正常收到 end 返回状态与正文', async () => {
  const h = harness();
  const promise = guard(h.start());
  await h.ready();
  h.response().end('payload');
  const result = await promise;
  assert.deepEqual([result.status, result.body, result.headers.ok], [200, 'payload', '1']);
});

test('响应 aborted 或 error 时 reject，迟到的 end 不改判', async () => {
  const aborted = harness();
  const p1 = guard(aborted.start());
  await aborted.ready();
  aborted.response().emit('aborted');
  await assert.rejects(p1, /response aborted/);
  const broken = harness();
  const promise = guard(broken.start());
  await broken.ready();
  let settled = 0;
  let resolved = false;
  const observed = promise.then(() => { settled++; resolved = true; }, () => { settled++; });
  broken.response().emit('error', new Error('read ECONNRESET'));
  await assert.rejects(promise, /read ECONNRESET/);
  broken.response().emit('aborted');
  broken.response().end('late');
  await observed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, 1);
  assert.equal(resolved, false);
});

test('请求 error 与响应断流同时出现只 reject 一次', async () => {
  const h = harness();
  const promise = guard(h.start());
  await h.ready();
  let settled = 0;
  const observed = promise.then(() => { settled++; }, () => { settled++; });
  h.request.emit('error', new Error('socket hang up'));
  h.response().emit('aborted');
  await assert.rejects(promise, /socket hang up/);
  await observed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, 1);
});
