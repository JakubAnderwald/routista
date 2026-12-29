import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { FeatureCollection } from 'geojson';
import type { ComponentType } from 'react';

const mocks = vi.hoisted(() => ({
    extract: vi.fn(),
    generateRoute: vi.fn(),
    downloadGPX: vi.fn(),
    track: vi.fn(),
    variant: vi.fn(() => 'B'),
}));

// The Leaflet and canvas children are out of scope: stand-ins expose the props the wizard drives.
vi.mock('next/dynamic', () => ({
    default: (loader: () => unknown): ComponentType<Record<string, never>> => {
        const source = String(loader);
        if (source.includes('AreaSelector')) {
            return function AreaSelectorStub({ onAreaSelect }: { onAreaSelect: (c: [number, number], r: number) => void }) {
                return <button data-testid="pick-area" onClick={() => onAreaSelect([52.5, 13.4], 2000)} />;
            } as never;
        }
        if (source.includes('ShapeEditor')) {
            return function ShapeEditorStub({ imageSrc, onSave, onCancel }: {
                imageSrc: string | null;
                onSave: (p: { x: number; y: number }[]) => void;
                onCancel: () => void;
            }) {
                return (
                    <div data-testid="editor" data-src={imageSrc ?? ''}>
                        <button data-testid="editor-save" onClick={() => onSave([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }])} />
                        <button data-testid="editor-cancel" onClick={onCancel} />
                    </div>
                );
            } as never;
        }
        return function ResultMapStub() {
            return <div data-testid="result-map" />;
        } as never;
    },
}));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/components/ABTestProvider', () => ({ useABVariant: mocks.variant }));
vi.mock('@/components/ShareModal', () => ({
    ShareModal: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="share-modal" /> : null),
}));
vi.mock('@/lib/imageProcessing', () => ({ extractShapeFromImage: mocks.extract }));
vi.mock('@/lib/routeGenerator', () => ({ generateRoute: mocks.generateRoute }));
vi.mock('@/lib/gpxGenerator', () => ({ generateGPX: () => '<gpx/>', downloadGPX: mocks.downloadGPX }));
vi.mock('@/lib/analytics', () => ({ track: mocks.track, startTiming: () => () => 5 }));

import CreateClient from '../../src/app/[locale]/create/CreateClient';
import { RouteRequestError } from '../../src/lib/routeErrors';

const SQUARE: [number, number][] = [[0, 0], [1, 0], [1, 1], [0, 1]];
const ROUTE: FeatureCollection = {
    type: 'FeatureCollection',
    features: [{
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: [[13.4, 52.5], [13.41, 52.5], [13.41, 52.51]] },
    }],
};

const status = (id: string) => screen.getByTestId(id).getAttribute('data-value');
const click = (id: string) => fireEvent.click(screen.getByTestId(id));

function upload(name = 'shape.png') {
    const file = new File(['x'], name, { type: 'image/png' });
    fireEvent.change(screen.getByTestId('create-image-upload-input'), { target: { files: [file] } });
}

async function toAreaStep() {
    upload();
    await waitFor(() => expect(status('has-shape-points')).toBe('true'));
    click('upload-next-button');
    click('pick-area');
}

describe('CreateClient', () => {
    const alert = vi.fn();
    const createObjectURL = vi.fn();
    const revokeObjectURL = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.variant.mockReturnValue('B');
        mocks.extract.mockResolvedValue({ points: SQUARE, isLikelyNoise: false });
        mocks.generateRoute.mockResolvedValue(ROUTE);
        let n = 0;
        createObjectURL.mockImplementation(() => `blob:${++n}`);
        vi.stubGlobal('alert', alert);
        vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('goes from upload to a downloadable route', async () => {
        render(<CreateClient />);
        expect(mocks.track).toHaveBeenCalledWith('wizard_started', {});
        expect(screen.getByTestId('upload-next-button')).toBeDisabled();

        await toAreaStep();
        click('area-generate-button');

        expect(await screen.findByTestId('result-map')).toBeInTheDocument();
        const [{ coordinates, mode }] = mocks.generateRoute.mock.calls[0];
        expect(mode).toBe('foot-walking');
        expect(coordinates).toHaveLength(SQUARE.length);
        // Scaled around the area picked on the map.
        expect(coordinates[0][0]).toBeCloseTo(52.5, 1);

        click('result-download-button');
        expect(mocks.downloadGPX).toHaveBeenCalledWith('<gpx/>', 'routista-route.gpx');
        expect(mocks.track).toHaveBeenCalledWith('gpx_exported', expect.objectContaining({ transport_mode: 'foot-walking' }));

        click('result-share-button');
        expect(screen.getByTestId('share-modal')).toBeInTheDocument();
        click('result-back-button');
        expect(status('current-step')).toBe('area');
    });

    it('asks for the mode on its own step in variant A', async () => {
        mocks.variant.mockReturnValue('A');
        render(<CreateClient />);

        await toAreaStep();
        click('area-next-button');
        expect(status('current-step')).toBe('mode');
        expect(screen.getByTestId('mode-generate-button')).toBeDisabled();
        click('mode-back-button');
        expect(status('current-step')).toBe('area');
    });

    it.each([
        ['no route', new RouteRequestError('No route found', 'no-route'), 'errors.noRoute'],
        ['a rate limit', new RouteRequestError('Too many requests', 'rate-limited'), 'errors.rateLimited'],
        ['a server failure', new RouteRequestError('Failed', 'failed'), 'errors.failed'],
        ['a network failure', new TypeError('Failed to fetch'), 'errors.failed'],
    ])('shows a translated message for %s and returns to the area step', async (_label, error, key) => {
        mocks.generateRoute.mockRejectedValue(error);
        render(<CreateClient />);

        await toAreaStep();
        click('area-generate-button');

        await waitFor(() => expect(alert).toHaveBeenCalledWith(key));
        expect(status('current-step')).toBe('area');
        expect(mocks.track).toHaveBeenCalledWith('generation_result', expect.objectContaining({ status: 'error' }));
    });

    it.each([
        ['says so when part of the shape was left out', { skippedWaypoints: 2 }, 1],
        ['says nothing about it for a complete route', {}, 0],
    ])('%s', async (_label, properties, notices) => {
        mocks.generateRoute.mockResolvedValue({ ...ROUTE, features: [{ ...ROUTE.features[0], properties }] });
        render(<CreateClient />);

        await toAreaStep();
        click('area-generate-button');

        await screen.findByTestId('result-map');
        expect(screen.queryAllByText('result.simplified')).toHaveLength(notices);
    });

    it('explains a river check only while it is still running after the delay', async () => {
        let finish!: (route: FeatureCollection) => void;
        mocks.generateRoute.mockImplementation((_options, onProgress) => {
            onProgress('river-check');
            return new Promise(resolve => { finish = resolve; });
        });
        render(<CreateClient />);
        await toAreaStep();
        vi.useFakeTimers();
        try {
            click('area-generate-button');
            await act(() => vi.advanceTimersByTimeAsync(100));
            expect(screen.queryByTestId('river-check-notice')).toBeNull();
            await act(() => vi.advanceTimersByTimeAsync(5_000));
            expect(screen.getByTestId('river-check-notice')).toBeInTheDocument();
        } finally {
            vi.useRealTimers();
        }
        await act(async () => finish(ROUTE));
        expect(screen.getByTestId('result-map')).toBeInTheDocument();
    });

    it('creates one URL per image and revokes it on replace and unmount', async () => {
        const { unmount } = render(<CreateClient />);

        upload('one.png');
        await waitFor(() => expect(status('has-shape-points')).toBe('true'));
        click('manual-draw-button');
        expect(screen.getByTestId('editor').dataset.src).toBe('blob:1');
        click('editor-cancel');
        click('manual-draw-button');
        expect(createObjectURL).toHaveBeenCalledOnce();
        expect(revokeObjectURL).not.toHaveBeenCalled();
        click('editor-cancel');

        upload('two.png');
        await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:1'));
        unmount();
        expect(revokeObjectURL).toHaveBeenLastCalledWith('blob:2');
    });

    it('ignores an example that finishes downloading after leaving the page', async () => {
        let arrive!: (response: unknown) => void;
        vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { arrive = resolve; })));
        const { unmount } = render(<CreateClient />);
        fireEvent.click(screen.getByLabelText('star'));

        unmount();
        await act(async () => arrive({ blob: async () => new Blob(['x']) }));

        expect(createObjectURL).not.toHaveBeenCalled();
        expect(mocks.extract).not.toHaveBeenCalled();
    });

    it('accepts a drawn shape without an image', () => {
        render(<CreateClient />);

        click('manual-draw-button');
        click('editor-save');

        expect(status('has-shape-points')).toBe('true');
        expect(status('has-image')).toBe('false');
        expect(mocks.track).toHaveBeenCalledWith('shape_selected', { source: 'draw', point_count: 3 });
    });

    it('warns about noisy images and reports ones it cannot read', async () => {
        mocks.extract.mockResolvedValueOnce({ points: SQUARE, isLikelyNoise: true });
        render(<CreateClient />);
        upload();
        expect(await screen.findByText(/warning/)).toBeInTheDocument();

        mocks.extract.mockRejectedValueOnce(new Error('unreadable'));
        fireEvent.click(await screen.findByTestId('create-image-upload-clear'));
        upload();
        await waitFor(() => expect(alert).toHaveBeenCalledWith('upload.error'));
    });

    it('loads an example, and reports one that fails to download', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce({ blob: async () => new Blob(['x']) });
        vi.stubGlobal('fetch', fetchMock);
        render(<CreateClient />);

        fireEvent.click(screen.getByLabelText('star'));
        await waitFor(() => expect(mocks.track).toHaveBeenCalledWith('shape_selected', { source: 'example', point_count: 4 }));

        fetchMock.mockRejectedValueOnce(new Error('offline'));
        fireEvent.click(screen.getByLabelText('heart'));
        await waitFor(() => expect(alert).toHaveBeenCalledWith('upload.error'));
    });
});
