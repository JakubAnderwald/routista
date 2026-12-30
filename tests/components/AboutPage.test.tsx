import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next-intl/server', () => ({
    getTranslations: async () => Object.assign((key: string) => key, { raw: (key: string) => key }),
    setRequestLocale: vi.fn(),
}));
vi.mock('@/i18n/routing', () => ({ Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('@/i18n/pageMetadata', () => ({ getPageMetadata: vi.fn() }));
vi.mock('@/components/SupportButton', () => ({ SupportButton: () => null }));

import AboutPage from '@/app/[locale]/about/page';

describe('AboutPage', () => {
    it('gives every feature text a dark mode color', async () => {
        render(await AboutPage({ params: Promise.resolve({ locale: 'en' }) }));

        const texts = screen.getAllByText(/^features\.items\./);
        expect(texts).toHaveLength(14);
        // Without one, the text stays dark gray on the dark background.
        const unreadable = texts.filter(text => !text.className.includes('dark:text-'));
        expect(unreadable.map(text => text.textContent)).toEqual([]);
    });
});
