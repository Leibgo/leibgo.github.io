import { readFile, writeFile } from 'node:fs/promises';
import { Resvg } from '@resvg/resvg-js';

const jobs = [
  ['assets/dreaming-memory-hybrid-recall.svg', 'assets/dreaming-memory-hybrid-recall.png'],
  ['assets/dreaming-memory-index-sync.svg', 'assets/dreaming-memory-index-sync.png'],
  ['assets/dreaming-memory-rerank.svg', 'assets/dreaming-memory-rerank.png'],
  ['assets/dreaming-memory-injection.svg', 'assets/dreaming-memory-injection.png'],
  ['assets/dreaming-memory-applies-when.svg', 'assets/dreaming-memory-applies-when.png'],
];

for (const [src, dest] of jobs) {
  const svg = await readFile(src);
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'zoom', value: 2 },
    font: { loadSystemFonts: true },
    background: '#ffffff',
  });
  const png = resvg.render().asPng();
  await writeFile(dest, png);
  console.log(dest, png.length);
}
