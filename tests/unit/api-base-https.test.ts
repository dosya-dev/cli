import { describe, it, expect } from "bun:test";
import { insecureApiBaseReason, assertSecureApiBase } from "../../src/api-base";
import { DosyaClient } from "../../src/client";

// Security report 2026-12-08 (ct_D1cQ): DOSYA_API_BASE=http://... sent the API
// key as a bearer token in cleartext. Same rule as dosya-java's baseUrl.
describe("API base must be HTTPS", () => {
    it("accepts https and loopback http", () => {
        for (const base of [
            "https://api.dosya.dev",
            "https://staging.dosya.dev/",
            "http://localhost:4322",
            "http://127.0.0.1:8788",
            "http://[::1]:4322",
            "HTTP://LOCALHOST:4322",
        ]) {
            expect(insecureApiBaseReason(base)).toBeNull();
        }
    });

    it("rejects plain http to any other host", () => {
        for (const base of [
            "http://api.dosya.dev",
            "http://192.168.1.10:4322",
            "http://example.com",
        ]) {
            expect(insecureApiBaseReason(base)).toContain("must use HTTPS");
        }
    });

    it("is not fooled by hosts that only start like loopback", () => {
        for (const base of [
            "http://localhost.evil.com",
            "http://127.0.0.1.evil.com",
            "http://127.0.0.1@evil.com",
            "http://localhost:80@evil.com",
        ]) {
            expect(insecureApiBaseReason(base)).not.toBeNull();
        }
    });

    it("rejects other schemes and garbage", () => {
        for (const base of ["ftp://api.dosya.dev", "file:///etc/passwd", "api.dosya.dev", "", "not a url"]) {
            expect(insecureApiBaseReason(base)).not.toBeNull();
        }
    });

    it("DosyaClient refuses to be built with an http base, so no request can carry the key", () => {
        expect(() => new DosyaClient("http://192.168.1.10:4322", "dos_test")).toThrow("must use HTTPS");
        expect(() => new DosyaClient("http://localhost:4322", "dos_test")).not.toThrow();
        expect(() => assertSecureApiBase("https://api.dosya.dev")).not.toThrow();
    });
});
