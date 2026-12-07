#!/usr/bin/env node
'use strict';

/*
 * Fix for "× Missing File" on `homey app install` (Homey CLI 4.4 – 4.6.x).
 *
 * The CLI uploads the app archive as a streamed multipart request without a
 * Content-Length (chunked). Homey Pro answers "Missing File". This patch makes
 * the CLI read the archive into memory first and upload it with a filename and
 * a Content-Length. Same API, same login.
 *
 * Usage:   node fix-homey-cli.js           (patch)
 *          node fix-homey-cli.js --undo    (restore the original file)
 * Run it again after every `npm install -g homey` (an update overwrites it).
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const MARK = '[patched: buffered upload]';
const ORIGINAL = "form.append('app', app);";
const PATCHED = `// ${MARK} upload with filename + Content-Length
    let appData = app;
    if (app && typeof app.pipe === 'function') {
      const chunks = [];
      for await (const chunk of app) chunks.push(chunk);
      appData = Buffer.concat(chunks);
    }
    form.append('app', appData, { filename: 'app.tar.gz', contentType: 'application/gzip' });`;

function findFiles() {
  const roots = [];
  try {
    roots.push(execSync('npm root -g', { encoding: 'utf8' }).trim());
  } catch (e) { /* npm not on PATH */ }
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));

  const rel = path.join('homey-api', 'lib', 'HomeyAPI', 'HomeyAPIV3Local', 'ManagerDevkit.js');
  const found = new Set();
  for (const root of roots) {
    for (const base of [path.join(root, 'homey', 'node_modules'), root]) {
      const file = path.join(base, rel);
      if (fs.existsSync(file)) found.add(file);
    }
  }
  return [...found];
}

const undo = process.argv.includes('--undo');
const files = findFiles();
if (files.length === 0) {
  console.error('Homey CLI not found. Is it installed with "npm install -g homey"?');
  process.exit(1);
}

for (const file of files) {
  const backup = `${file}.orig`;
  const src = fs.readFileSync(file, 'utf8');

  if (undo) {
    if (fs.existsSync(backup)) {
      fs.copyFileSync(backup, file);
      console.log(`Restored: ${file}`);
    } else {
      console.log(`No backup, nothing to restore: ${file}`);
    }
    continue;
  }

  if (src.includes(MARK)) {
    console.log(`Already patched: ${file}`);
    continue;
  }
  if (!src.includes(ORIGINAL)) {
    console.error(`Unexpected content, not patched (CLI changed?): ${file}`);
    process.exitCode = 1;
    continue;
  }
  fs.copyFileSync(file, backup);
  fs.writeFileSync(file, src.replace(ORIGINAL, PATCHED));
  console.log(`Patched: ${file}`);
}

if (!undo && !process.exitCode) console.log('\nDone. Now run "homey app install" again in the app folder.');
