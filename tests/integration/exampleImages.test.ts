/**
 * Every built-in example has to survive the real shape extraction, or picking
 * it on the upload step dead-ends.
 */
import path from "path";
import { describe, it, expect } from "vitest";
import { EXAMPLES } from "@/components/ExampleSelector";
import { extractShapeFromImageNode } from "../utils/nodeImageProcessing";

describe("example images", () => {
    it.each(EXAMPLES)("$id yields a usable shape", async ({ src }) => {
        const points = await extractShapeFromImageNode(path.join(process.cwd(), "public", src), 150);

        expect(points.length).toBeGreaterThanOrEqual(100);
        expect(points.flat().every(v => v >= 0 && v <= 1)).toBe(true);
        // Fills a fair part of the image rather than a stray speck.
        const xs = points.map(p => p[0]);
        const ys = points.map(p => p[1]);
        expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(0.3);
        expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(0.3);
    });
});
