import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

console.log('packager start', root);

try {
  const paths = await packager({
    dir: root,
    name: 'Just Beat',
    platform: 'win32',
    arch: 'x64',
    out: `${root}/dist`,
    overwrite: true,
    asar: true,
    icon: `${root}/build/icon.ico`,
    extraResource: [`${root}/tools/yt-dlp.exe`],
    appVersion: version,
    buildVersion: version,
    appCopyright: 'GPL-3.0. Not affiliated with YouTube or Google.',
    win32metadata: {
      CompanyName: 'Just Beat',
      FileDescription: 'Just Beat for Windows',
      ProductName: 'Just Beat',
      InternalName: 'Just Beat',
      OriginalFilename: 'Just Beat.exe',
    },
    ignore: [
      /^\/test($|\/)/,
      /^\/probe/,
      /^\/tools($|\/)/,
      /^\/dist($|\/)/,
      /^\/dist-next($|\/)/,
      /^\/backup($|\/)/,
      /^\/docs\/team-notes($|\/)/,
      /^\/docs\/notes($|\/)/,
      /^\/pack[^/]*\.mjs$/,
      /^\/node_modules\/\.package-lock\.json$/,
    ],
  });
  console.log('packager done', paths);
} catch (error) {
  console.error('packager failed', error);
  process.exitCode = 1;
}
