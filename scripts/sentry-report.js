#!/usr/bin/env node
/**
 * WorkDaddy 诊断兼容入口。
 *
 * 远程 Sentry 上报已永久关闭；这里只保留安装标识、脱敏事件构造与 CLI 兼容，
 * 安装脚本/启动器仍可调用该入口，但不会发起任何网络请求或写入上报队列。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const plat = require('./platform.js');

const HOME = os.homedir();
const PROFILE_ID = String(process.env.WBSWITCH_PROFILE || 'workbuddy-cn').trim().toLowerCase();
const CLIENT_VARIANT = PROFILE_ID === 'workbuddy-ai' ? 'workbuddy-ai'
  : PROFILE_ID === 'codebuddy-cn' ? 'codebuddy-cn'
    : PROFILE_ID === 'codebuddy-intl' ? 'codebuddy-intl' : 'workbuddy';
const CLIENT_NAME = CLIENT_VARIANT === 'workbuddy-ai' ? 'WorkBuddy AI'
  : CLIENT_VARIANT === 'codebuddy-cn' ? 'WorkBuddy Code CN'
    : CLIENT_VARIANT === 'codebuddy-intl' ? 'WorkBuddy Code' : 'WorkBuddy';
const SHARED_DATA_DIR = process.env.WBSWITCH_SHARED_DATA_DIR
  || path.join(plat.appSupport, 'WorkDaddy');
const INSTALLATION_ID_FILE = path.join(SHARED_DATA_DIR, 'installation-id');
const MAX_TEXT = 6000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let processInstallationId = null;

function installationId() {
  if (processInstallationId) return processInstallationId;
  const readPersisted = () => {
    const value = fs.readFileSync(INSTALLATION_ID_FILE, 'utf8').trim();
    if (!UUID_PATTERN.test(value)) throw new Error('invalid installation id');
    try { fs.chmodSync(INSTALLATION_ID_FILE, 0o600); } catch (_) {}
    return value.toLowerCase();
  };
  try {
    processInstallationId = readPersisted();
    return processInstallationId;
  } catch (_) {}

  const generated = crypto.randomUUID().toLowerCase();
  let temp = '';
  try {
    fs.mkdirSync(SHARED_DATA_DIR, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(SHARED_DATA_DIR, 0o700); } catch (_) {}
    temp = `${INSTALLATION_ID_FILE}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(temp, generated + '\n', { flag: 'wx', mode: 0o600 });
    try {
      // Publish a fully-written inode atomically. Concurrent CN/AI starts either
      // create this link or read the winner; neither can observe a partial ID.
      fs.linkSync(temp, INSTALLATION_ID_FILE);
      try { fs.chmodSync(INSTALLATION_ID_FILE, 0o600); } catch (_) {}
      processInstallationId = generated;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      processInstallationId = readPersisted();
    }
  } catch (_) {
    // Identity is diagnostic only. Never make startup depend on persistence.
    processInstallationId = generated;
  } finally {
    if (temp) try { fs.unlinkSync(temp); } catch (_) {}
  }
  return processInstallationId;
}

function persistentInstallationId() {
  const id = installationId();
  try {
    return fs.readFileSync(INSTALLATION_ID_FILE, 'utf8').trim().toLowerCase() === id ? id : null;
  } catch (_) { return null; }
}

function readVersion() {
  try {
    const source = fs.readFileSync(path.join(__dirname, 'daemon.js'), 'utf8');
    const match = source.match(/DAEMON_VERSION\s*=\s*'([^']+)'/);
    return match ? match[1] : 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

function redactText(value) {
  return String(value == null ? '' : value)
    .replaceAll(HOME, '<HOME>')
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"']+/ig, '$1<redacted>')
    .replace(/(["']?(?:accessToken|refreshToken|idToken|token|cookie|password|secret|apiKey|authorization)["']?\s*[:=]\s*["']?)[^"'\s,}]+/ig, '$1<redacted>')
    .replace(/(https?:\/\/[^\s"']+)[?&](?:token|access_token|refresh_token)=[^&\s"']+/ig, '$1<redacted>')
    .slice(0, MAX_TEXT);
}

function sanitize(value, depth = 0) {
  if (depth > 4) return '<depth-limit>';
  if (typeof value === 'string') return redactText(value);
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitize(item, depth + 1));
  if (typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (/token|secret|password|cookie|authorization|credential|private.?key/i.test(key)) {
        result[key] = '<redacted>';
      } else {
        result[key] = sanitize(item, depth + 1);
      }
    }
    return result;
  }
  return redactText(value);
}

function makeEvent({ stage, message, level = 'error', tags = {}, extra = {}, exception = null }) {
  const version = readVersion();
  const event = {
    event_id: crypto.randomUUID().replaceAll('-', ''),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level,
    message: redactText(message || 'WorkDaddy telemetry event'),
    logger: 'workdaddy',
    release: `workdaddy@${version}`,
    user: { id: installationId() },
    tags: sanitize({
      source: 'workdaddy',
      stage: stage || 'unknown',
      client: CLIENT_VARIANT,
      client_name: CLIENT_NAME,
      workbuddy_variant: CLIENT_VARIANT === 'workbuddy-ai' ? 'workbuddy-ai' : CLIENT_VARIANT === 'workbuddy' ? 'workbuddy' : 'other',
      os: process.platform,
      arch: process.arch,
      workdaddy_version: version,
      ...tags,
    }),
    contexts: {
      runtime: { name: 'node', version: process.version },
      os: { name: process.platform, version: os.release() },
      client: { name: CLIENT_NAME, profile: PROFILE_ID, variant: CLIENT_VARIANT },
    },
    extra: sanitize(extra),
  };
  if (exception) {
    const error = exception instanceof Error ? exception : new Error(String(exception));
    event.exception = { values: [{ type: error.name || 'Error', value: redactText(error.message), stacktrace: { frames: [] } }] };
    if (error.stack) event.extra.stack = redactText(error.stack);
  }
  return event;
}

async function flushOutbox() {}

async function captureMessage() {
  return { disabled: true };
}

async function captureException() {
  return { disabled: true };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (key === 'dry-run') { args.dryRun = true; continue; }
    if (key === 'require-sent') { args.requireSent = true; continue; }
    args[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '';
  }
  return args;
}

async function cli() {
  const args = parseArgs(process.argv.slice(2));
  let message = args.message || '';
  if (args['message-file']) {
    try { message = fs.readFileSync(path.resolve(args['message-file']), 'utf8'); } catch (_) {}
  }
  let extra = {};
  let tags = {};
  try { if (args['extra-json']) extra = JSON.parse(args['extra-json']); } catch (_) {}
  try { if (args['tags-json']) tags = JSON.parse(args['tags-json']); } catch (_) {}
  if (args.dryRun) {
    const event = makeEvent({ stage: args.stage || 'manual', message, level: args.level || 'error', extra, tags });
    process.stdout.write(JSON.stringify(event, null, 2) + '\n');
    return;
  }
  const result = { disabled: true };
  process.stdout.write(JSON.stringify(result) + '\n');
  if (args.requireSent) process.exitCode = 1;
}

module.exports = {
  persistentInstallationId,
  captureMessage,
  captureException,
  flushOutbox,
  makeEvent,
};

if (require.main === module) {
  cli().catch((error) => {
    try { process.stderr.write(redactText(error && error.message) + '\n'); } catch (_) {}
    process.exitCode = 1;
  });
}
