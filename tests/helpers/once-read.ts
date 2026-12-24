import { spyOn, type Mock } from "bun:test";

/**
 * Runs `act` whenever a file that was opened by its path has been read whole,
 * before its reader gets the bytes: the moment in which somebody else saves the
 * file. `act` may hand over other bytes. End it with mockRestore().
 */
export function onceRead(act: (bytes: ArrayBuffer) => ArrayBuffer | void): Mock<typeof Bun.file> {
    const open = Bun.file.bind(Bun);
    return spyOn(Bun, "file").mockImplementation(((path: string) => {
        const file = open(path);
        return Object.defineProperty(file, "arrayBuffer", {
            value: async () => {
                const bytes = await new Response(file.stream()).arrayBuffer();
                return act(bytes) ?? bytes;
            },
        });
    }) as typeof Bun.file);
}
