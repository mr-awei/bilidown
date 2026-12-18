'use strict';

const path = require('node:path');
const { Library, DEFAULT_SOURCE_ROOT } = require('../src/main/library');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const dryRun = process.argv.includes('--dry-run');
const dataDir = path.resolve(arg('--data-dir', path.join(__dirname, '..', 'data')));
const sourceRoot = path.resolve(arg('--source-root', process.env.BILIDOWN_SOURCE_ROOT || DEFAULT_SOURCE_ROOT));

const lib = new Library(dataDir, { sourceRoot });
try {
  const result = lib.backfillAuthorInfoFiles({ dryRun });
  console.log(JSON.stringify({ dryRun, dataDir, sourceRoot, ...result }, null, 2));
  if (result.errors.length) process.exitCode = 1;
} finally {
  try { lib.db.close(); } catch { }
}
