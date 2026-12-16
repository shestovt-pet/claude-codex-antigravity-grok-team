'use strict';
const fs = require('fs'), path = require('path');
const { performance } = require('perf_hooks');
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

function hasCardDirectory(file) {
  try { return fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory() === true; }
  catch { return false; }
}

function readJobCard(file, bundle = file) {
  // У старых поручений карточка может лежать рядом с папкой комплекта.
  const source = file !== bundle && hasCardDirectory(bundle) && !fs.existsSync(file) ? bundle : file;
  return readCard(source, { retryMissingBundle: true });
}

// Частичный JSON тоже может быть следствием одновременной записи карточки.
function readCard(file, { retryMissingBundle = false, retryTransient = true } = {}) {
  let attempt = 0, missingDeadline;
  for (;;) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (retryMissingBundle && error.code === 'ENOENT' && path.basename(file) === 'card.json' && hasCardDirectory(file)) {
        missingDeadline ??= performance.now() + 2000;
        const remaining = missingDeadline - performance.now();
        if (remaining > 0) {
          Atomics.wait(waitBuffer, 0, 0, Math.min(50, remaining));
          continue;
        }
      }
      const retryable = ['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || error instanceof SyntaxError;
      if (!retryTransient || !retryable || attempt >= 8) {
        logFailure(error);
        throw error;
      }
      Atomics.wait(waitBuffer, 0, 0, 50 * ++attempt);
    }
  }
}

// Не выводим message/stack: там могут оказаться тексты поручения и пути.
function logFailure(error) {
  const allowed = ['EBUSY', 'EPERM', 'EACCES', 'ENOENT', 'EIO'];
  const code = allowed.includes(error?.code) ? error.code : error instanceof SyntaxError ? 'JSON' : 'ERROR';
  console.error('Codex: сбой операции (' + code + ').');
}

function guarded(fn) {
  return (...args) => {
    try {
      return Promise.resolve(fn(...args)).catch(logFailure);
    } catch (error) {
      logFailure(error);
    }
  };
}

module.exports = { readCard, readJobCard, hasCardDirectory, logFailure, guarded };
