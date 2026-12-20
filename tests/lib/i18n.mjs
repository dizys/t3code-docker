// Page scripts call Setup's message functions (client/i18n.js), so a test that
// runs one in its own vm context loads those first. English by default; pass a
// locale to run the scripts in another language with its real catalog.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { i18nGlobals } from '../../docker/setup/i18n.mjs';

export const I18N_SOURCE = readFileSync(new URL('../../docker/setup/client/i18n.js', import.meta.url), 'utf8');

/** Adds the message functions (t, tn, th, tc, tm, T3I18n) to a vm context and returns it. */
export const withI18n = (context, locale = 'en') => {
  Object.assign(context, i18nGlobals(locale));
  vm.runInContext(I18N_SOURCE, context, { filename: 'client/i18n.js' });
  return context;
};
