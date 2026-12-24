import { describe, it, expect, spyOn } from "bun:test";
import { ProgressBar } from "../../src/progress";

describe("ProgressBar", () => {
    it("should create a progress bar", () => {
        const bar = new ProgressBar("test.txt", 1000);
        expect(bar).toBeDefined();
    });

    it("should track bytes via update()", () => {
        const bar = new ProgressBar("test.txt", 1000);
        // update doesn't throw
        bar.update(500);
        bar.update(500);
    });

    it("should handle finish()", () => {
        const bar = new ProgressBar("test.txt", 1000);
        bar.update(500);
        // finish doesn't throw
        bar.finish();
    });

    it("should handle zero-size files", () => {
        const bar = new ProgressBar("empty.txt", 0);
        bar.finish();
    });

    it("says how fast and how long only once something has been sent", async () => {
        const lines: string[] = [];
        const write = spyOn(process.stderr, "write").mockImplementation(((s: string) => { lines.push(s); return true; }) as typeof process.stderr.write);
        const tty = process.stderr.isTTY;
        process.stderr.isTTY = true;
        try {
            // A file sent in one request stands at 0% until the server has it.
            const waiting = new ProgressBar("a.txt", 1000);
            await Bun.sleep(5);
            waiting.update(0);
            const moving = new ProgressBar("b.txt", 1000);
            await Bun.sleep(5);
            moving.update(500);
            moving.finish();
        } finally {
            process.stderr.isTTY = tty;
            write.mockRestore();
        }
        expect(lines[0]).toContain("0%");
        expect(lines[0]).not.toMatch(/left|\/s/);
        expect(lines[1]).toMatch(/50% .*\/s \| .*left/);
        expect(lines[2]).toMatch(/100% .*\/s \| <1s/);
    });

    describe("createTransform()", () => {
        it("should create a TransformStream", () => {
            const bar = new ProgressBar("test.txt", 1000);
            const transform = bar.createTransform();
            expect(transform).toBeInstanceOf(TransformStream);
        });

        it("should pass data through and track bytes", async () => {
            const bar = new ProgressBar("test.txt", 100);
            const transform = bar.createTransform();

            const input = new Uint8Array([1, 2, 3, 4, 5]);
            const source = new ReadableStream({
                start(controller) {
                    controller.enqueue(input);
                    controller.close();
                },
            });

            const output = source.pipeThrough(transform);
            const reader = output.getReader();

            const { value } = await reader.read();
            expect(value).toEqual(input);

            const { done } = await reader.read();
            expect(done).toBe(true);
        });
    });
});
