/**
 * Every section of the window is drawn by somebody.
 *
 * A section is a method that draws into the element it is given, and nothing else in the plugin
 * refers to it but the screen that shows it. When #163 moved the sections out of the settings tab,
 * the reset's moved without the line that called it: the code stayed, its tests stayed green, and
 * from 0.5.7 to 0.9.4 a reset could be received and not started (issue #519).
 *
 * The compiler cannot see this. `noUnusedLocals` covers a private method and a section is public,
 * because the screen drawing it lives in another file.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const PANELS = path.join(root, 'plugin/src/obsidian/panels.ts');

const sections = [...readFileSync(PANELS, 'utf8').matchAll(/^ {2}(\w+Section)\(/gm)].map((m) => m[1]);
if (sections.length === 0) {
  console.error('sections: found none in plugin/src/obsidian/panels.ts, so this check is looking for the wrong shape');
  process.exit(1);
}

const source = readdirSync(path.join(root, 'plugin/src'), { recursive: true })
  .filter((f) => f.endsWith('.ts'))
  .map((f) => readFileSync(path.join(root, 'plugin/src', f), 'utf8'))
  .join('\n');

const undrawn = sections.filter((name) => !source.includes(`.${name}(`));
if (undrawn.length > 0) {
  console.error(
    `sections: ${undrawn.join(', ')} in plugin/src/obsidian/panels.ts ${undrawn.length === 1 ? 'is' : 'are'} drawn by ` +
      'no screen, so nobody can reach what is in there. Call it from plugin/src/obsidian/view.ts, or delete it.',
  );
  process.exit(1);
}
console.log(`sections: all ${sections.length} of the window's are drawn`);
