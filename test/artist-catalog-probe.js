'use strict';

// Thin self-spawning runner for the Item 4 artist-catalog end-to-end probe.
// Delegates every check to artist-page-insights-probe.js so there is one
// source of truth for the Explore catalog, All Songs ordering, Albums /
// Singles & EPs partition, dedupe, partial failure and cache behaviour.
// Run from desktop-app/: node test/artist-catalog-probe.js

const path = require('path');
const { spawn } = require('child_process');

const child = spawn(process.execPath, ['test/artist-page-insights-probe.js'], {
  cwd: path.join(__dirname, '..'),
  stdio: 'inherit',
});

child.on('close', (code) => {
  process.exit(typeof code === 'number' ? code : 1);
});

child.on('error', (err) => {
  console.error(err);
  process.exit(1);
});
