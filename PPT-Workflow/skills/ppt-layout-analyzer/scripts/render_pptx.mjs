import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [entry, input, output, scaleText] = process.argv.slice(2);
const { FileBlob, PresentationFile } = await import(pathToFileURL(entry).href);
const presentation = await PresentationFile.importPptx(await FileBlob.load(input));
const slides = presentation.slides.items;
const scale = Number(scaleText);
let rendered = 0;
const errors = [];
for (const [index, slide] of slides.entries()) {
  try {
    const png = await presentation.export({ slide, format: 'png', scale });
    await writeFile(join(output, `page-${index + 1}.png`), new Uint8Array(await png.arrayBuffer()));
    rendered += 1;
  } catch (error) {
    errors.push({ page: index + 1, message: String(error) });
  }
}
if (rendered === 0) throw new Error(JSON.stringify(errors));
await writeFile(join(output, 'render.json'), JSON.stringify({ count: slides.length, errors }));
