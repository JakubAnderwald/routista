// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { mayBeLive, waitUntilDeployed } from '../../scripts/nightly/deploy.mjs';

const SHA = '27175c8ab564ec8bfbe73855be65c3a908478668';
const URL = 'https://routista-abc.vercel.app';

/** A finished deployment appears on GitHub at the given poll. */
function fakeIo(finishedAtPoll = Infinity) {
    let poll = 0;
    return {
        sleep: vi.fn(async () => {}),
        log: vi.fn(),
        finishedUrl: vi.fn(async () => (++poll >= finishedAtPoll ? URL : null)),
        vercelDeployments: vi.fn(async (): Promise<{ state: string }[]> => []),
        requestDeployment: vi.fn(async () => {}),
    };
}

describe('waitUntilDeployed', () => {
    it('leaves Vercel alone when the deployment finishes by itself', async () => {
        const io = fakeIo(4);
        expect(await waitUntilDeployed(SHA, io)).toBe(URL);
        expect(io.vercelDeployments).not.toHaveBeenCalled();
        expect(io.requestDeployment).not.toHaveBeenCalled();
    });

    it('requests a deployment once when Vercel missed the merge', async () => {
        const io = fakeIo(13);
        expect(await waitUntilDeployed(SHA, io)).toBe(URL);
        expect(io.requestDeployment).toHaveBeenCalledExactlyOnceWith(SHA);
    });

    it('does not request a second deployment while one is building', async () => {
        const io = fakeIo(20);
        io.vercelDeployments.mockResolvedValue([{ state: 'BUILDING' }]);
        expect(await waitUntilDeployed(SHA, io)).toBe(URL);
        expect(io.requestDeployment).not.toHaveBeenCalled();
    });

    it('keeps waiting when Vercel cannot be asked, and says so if nothing arrives', async () => {
        const late = fakeIo(20);
        late.vercelDeployments.mockRejectedValue(new Error('not logged in'));
        expect(await waitUntilDeployed(SHA, late)).toBe(URL);

        const never = fakeIo();
        never.vercelDeployments.mockRejectedValue(new Error('not logged in'));
        await expect(waitUntilDeployed(SHA, never)).rejects.toThrow(/10 minutes.*not logged in/);
        expect(never.requestDeployment).not.toHaveBeenCalled();
    });

    it('gives up after 10 minutes and mentions the request', async () => {
        const io = fakeIo();
        await expect(waitUntilDeployed(SHA, io)).rejects.toThrow(/10 minutes.*was requested/);
        expect(io.sleep.mock.calls.flat().reduce((sum: number, sec) => sum + Number(sec), 0)).toBe(600);
    });

    it('stops at once when the deployment failed', async () => {
        const io = fakeIo();
        io.finishedUrl.mockRejectedValue(new Error('Production deployment failed'));
        await expect(waitUntilDeployed(SHA, io)).rejects.toThrow('Production deployment failed');
        expect(io.sleep).toHaveBeenCalledTimes(1);
    });
});

describe('mayBeLive', () => {
    it.each([
        ['no deployment', [], false],
        ['a failed one', [{ state: 'ERROR' }], false],
        ['a canceled one', [{ state: 'CANCELED' }], false],
        ['a finished one', [{ state: 'READY' }], true],
        ['one still building', [{ state: 'ERROR' }, { state: 'BUILDING' }], true],
    ])('with %s', async (_name, deployments, expected) => {
        const io = fakeIo();
        io.vercelDeployments.mockResolvedValue(deployments);
        expect(await mayBeLive(SHA, io)).toBe(expected);
    });

    it('assumes yes when Vercel cannot be asked', async () => {
        const io = fakeIo();
        io.vercelDeployments.mockRejectedValue(new Error('offline'));
        expect(await mayBeLive(SHA, io)).toBe(true);
    });
});
