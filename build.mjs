// Empaqueta src/ en un único HTML autocontenido: dist/dsp-diagnostico.html
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const strip = (f) => readFileSync(new URL(`./src/${f}`, import.meta.url), 'utf8')
  .replace(/^import\s[\s\S]*?from\s+'[^']+';\s*$/gm, '')
  .replace(/^export\s*\{[^}]*\};?\s*$/gm, '')
  .replace(/^export (const|function|class) /gm, '$1 ');
const js = ['nativeble.js', 'models.js', 'protocol.js', 'eqlogic.js', 'eqimport.js', 'autoeq.js', 'tuning.js', 'scene.js', 'subs.js', 'help.js', 'cloud.js', 'app.js'].map(strip).join('\n');
const html = readFileSync(new URL('./src/index.html', import.meta.url), 'utf8').replace('/*__APP__*/', () => js);
mkdirSync(new URL('./dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('./dist/dsp-diagnostico.html', import.meta.url), html);
writeFileSync(new URL('./index.html', import.meta.url), html);
console.log('dist/dsp-diagnostico.html', html.length, 'bytes');
