import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const { replayIntegration } = vi.hoisted(() => ({ replayIntegration: vi.fn() }));

vi.mock('next-intl', () => ({
    useTranslations: () => (key: string) => key,
}));

vi.mock('@sentry/nextjs', () => ({
    init: vi.fn(),
    replayIntegration,
    captureRouterTransitionStart: vi.fn(),
}));

import { ShapeEditor } from '../../src/components/ShapeEditor';

const SQUARE = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];

describe('ShapeEditor', () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();

    const setup = (initialPoints = SQUARE) => {
        const { container } = render(
            <ShapeEditor imageSrc={null} initialPoints={initialPoints} onSave={onSave} onCancel={onCancel} />
        );
        return {
            canvas: container.querySelector('svg.cursor-crosshair')!,
            circles: () => container.querySelectorAll('circle'),
            undo: screen.getByRole('button', { name: 'undo' }),
            clear: screen.getByRole('button', { name: 'clear' }),
            save: screen.getByRole('button', { name: 'save' }),
        };
    };

    beforeEach(() => {
        onSave.mockClear();
        onCancel.mockClear();
        // jsdom has no layout; give the canvas a size so clicks map to coordinates.
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 100));
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('shows text labels on undo and clear', () => {
        const { undo, clear } = setup();

        expect(undo).toHaveTextContent('undo');
        expect(clear).toHaveTextContent('clear');
    });

    it('removes one point per undo click, however fast', () => {
        const { undo, circles } = setup();

        fireEvent.click(undo);
        expect(circles()).toHaveLength(3);
        fireEvent.click(undo);
        fireEvent.click(undo);
        expect(circles()).toHaveLength(1);
    });

    it('clears all points and disables undo, clear and save', () => {
        const { undo, clear, save, circles } = setup();

        fireEvent.click(clear);

        expect(circles()).toHaveLength(0);
        expect(undo).toBeDisabled();
        expect(clear).toBeDisabled();
        expect(save).toBeDisabled();
    });

    it('adds a point where the canvas is clicked and saves the shape', () => {
        const { canvas, save } = setup(SQUARE.slice(0, 2));

        fireEvent.click(canvas, { clientX: 100, clientY: 25 });
        fireEvent.click(save);

        expect(onSave).toHaveBeenCalledWith([...SQUARE.slice(0, 2), { x: 0.5, y: 0.25 }]);
    });

    it('cancels without saving', () => {
        setup();

        fireEvent.click(screen.getByRole('button', { name: 'cancel' }));

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onSave).not.toHaveBeenCalled();
    });

    // Sentry ROUTISTA-B: renaming the test id would bring the false rage clicks back.
    it("matches Replay's slow-click ignore list on undo only", async () => {
        const { undo, clear, save } = setup();

        await import('../../instrumentation-client');
        const selector = replayIntegration.mock.calls[0][0].slowClickIgnoreSelectors.join(',');

        expect(undo.matches(selector)).toBe(true);
        expect(clear.matches(selector)).toBe(false);
        expect(save.matches(selector)).toBe(false);
    });
});
