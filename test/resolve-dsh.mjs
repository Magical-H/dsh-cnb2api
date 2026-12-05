// Test-only resolver for the @deepseek-ai packages the plugin imports.
//
// In DSH those resolve from the running installation; a bare `node --test` has
// no node_modules here, so this hook points them at the live install or a local
// test-only install. Affects the test process only.
import { register } from 'node:module';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const INSTALL = process.env.DSH_INSTALL_DIR
  || '/Applications/DSH NEXT.app/Contents/Resources/app.asar';
const LOCAL = process.env.DSH_TEST_LOCAL_INSTALL
  || resolve(fileURLToPath(new URL('..', import.meta.url)), 'node_modules/@deepseek-ai');
const HOST_PREFIX = process.env.DSH_INSTALL_DIR && !process.env.DSH_INSTALL_DIR.endsWith('@deepseek-ai')
  ? join(process.env.DSH_INSTALL_DIR, 'node_modules', '@deepseek-ai')
  : process.env.DSH_INSTALL_DIR;
const HOST_OK = HOST_PREFIX && existsSync(join(HOST_PREFIX, 'schemastery', 'lib', 'index.mjs'));
const USE_LOCAL = !HOST_OK && existsSync(join(LOCAL, 'schemastery', 'lib', 'index.mjs'));

// Local install: LOCAL is .../node_modules/@deepseek-ai, so name is appended directly.
// DSH install: INSTALL is .../app.asar, so node_modules/@deepseek-ai is prepended.
const PREFIX = USE_LOCAL ? LOCAL : (HOST_PREFIX || join(INSTALL, 'node_modules', '@deepseek-ai'));
const PREFIX_URL = pathToFileURL(PREFIX + '/').href.replace(/\/$/, '');

/** Real entry points, read from each package's exports["."]. */
const ENTRY = {
  schemastery: '/lib/index.mjs',
  'dsh-tools': '/lib/index.js',
  'dsh-llm': '/lib/index.js',
};

register(`data:text/javascript,${encodeURIComponent(`
const PREFIX_URL = ${JSON.stringify(PREFIX_URL)};
const ENTRY = ${JSON.stringify(ENTRY)};
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@deepseek-ai/')) {
    const name = specifier.slice('@deepseek-ai/'.length);
    if (ENTRY[name]) {
      return {
        url: PREFIX_URL + '/' + name + ENTRY[name],
        shortCircuit: true,
        format: 'module',
      };
    }
  }
  return next(specifier, context);
}
`)}`);
