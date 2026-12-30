import { describe, expect, it, vi } from 'vitest';

vi.mock('next-intl/navigation', () => ({
    createNavigation: () => ({}),
}));

import { routing } from '@/i18n/routing';
import en from '../../messages/en.json';
import de from '../../messages/de.json';
import pl from '../../messages/pl.json';
import da from '../../messages/da.json';

const messages: Record<string, object> = { en, de, pl, da };

/** Every text's dotted key, such as `CreatePage.errors.noRoute`. */
function keysOf(node: object, prefix = ''): string[] {
    return Object.entries(node).flatMap(([key, value]) =>
        typeof value === 'object' ? keysOf(value, `${prefix}${key}.`) : [`${prefix}${key}`]
    );
}

describe('messages', () => {
    it('covers every supported locale', () => {
        expect(Object.keys(messages).sort()).toEqual([...routing.locales].sort());
    });

    // A missing key shows up on the page as its name, such as "CreatePage.errors.noRoute".
    it.each(Object.keys(messages))('%s has the same keys as English', locale => {
        expect(keysOf(messages[locale]).sort()).toEqual(keysOf(en).sort());
    });
});
