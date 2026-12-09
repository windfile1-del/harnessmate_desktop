import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const studyMate = path.resolve(process.argv[2] || 'D:/study-mate');
const output = path.join(root, 'release', 'study-mate', 'hm.plugin.study-mate');
const source = path.join(root, 'plugins', 'local', 'hm.plugin.study-mate');
const fromStudyMate = createRequire(path.join(studyMate, 'package.json'));
const { build, transform } = fromStudyMate('esbuild');
const packages = [
  { name: 'Marked', packageName: 'marked', license: 'LICENSE.md' },
  { name: 'DOMPurify', packageName: 'dompurify', license: 'LICENSE' },
  { name: 'KaTeX', packageName: 'katex', license: 'LICENSE' },
];
const moduleDir = (name) => path.join(studyMate, 'node_modules', name);

const bundle = await build({
  stdin: {
    contents: [
      "import { Marked } from 'marked';",
      "import DOMPurify from 'dompurify';",
      "import katex from 'katex';",
      'window.StudyReaderVendor = { Marked, DOMPurify, katex };',
    ].join('\n'),
    resolveDir: studyMate,
    sourcefile: 'study-mate-reader-vendor.js',
  },
  bundle: true, minify: true, legalComments: 'none', format: 'iife', target: 'es2022', write: false,
});
const katexDirectory = path.join(moduleDir('katex'), 'dist');
let css = await fs.readFile(path.join(katexDirectory, 'katex.min.css'), 'utf8');
css = css.replace(/,\s*url\([^)]+\)\s*format\(["']?(?:woff|truetype)["']?\)/g, '');
for (const [original, font] of [...css.matchAll(/url\((fonts\/[\w.-]+\.woff2)\)/g)]) {
  const bytes = await fs.readFile(path.join(katexDirectory, font));
  css = css.replaceAll(original, `url(data:font/woff2;base64,${bytes.toString('base64')})`);
}
const styles = await transform(css, { loader: 'css', minify: true, target: 'chrome120' });
const notices = await Promise.all(packages.map(async ({ name, packageName, license }) => {
  const directory = moduleDir(packageName);
  const metadata = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
  const text = await fs.readFile(path.join(directory, license), 'utf8');
  return `${name} ${metadata.version}\n\n${text.trim()}\n`;
}));

await fs.cp(source, output, { recursive: true });
await Promise.all([
  fs.writeFile(path.join(output, 'ui', 'reader-vendor.js'), bundle.outputFiles[0].contents),
  fs.writeFile(path.join(output, 'ui', 'reader-vendor.css'), styles.code),
  fs.writeFile(path.join(output, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n--------------------\n\n')),
]);
console.log(output);
