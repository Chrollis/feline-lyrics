// The desktop tests load main-process sources directly, and those sources keep
// the `.js` specifiers the bundler resolves. Register the resolver that teaches
// Node type stripping the same mapping for the test process only.
import { register } from 'node:module';

register('./ts-resolve.mjs', import.meta.url);
