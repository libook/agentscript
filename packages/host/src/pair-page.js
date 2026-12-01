import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const html = fs.readFileSync(fileURLToPath(new URL('./pair-page.html', import.meta.url)), 'utf8');
export function pairPageHtml() {
  return html;
}