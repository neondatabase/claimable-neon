import { describe, expect, it } from "vitest";

import { isServiceError } from "../lib/errors/errors.ts";
import { realtimeRotated, realtimeWebSocketUrl } from "../lib/neon/provisioning.ts";
import { REALTIME_REGIONS, requireRealtimeRegion } from "../lib/neon/regions.ts";

describe("realtimeWebSocketUrl", () => {
	it("turns Neon's https invocation URL into the wss URL @neon/realtime connects to", () => {
		expect(realtimeWebSocketUrl("https://ep-test.rt.c-1.us-east-2.aws.neon.tech/")).toBe(
			"wss://ep-test.rt.c-1.us-east-2.aws.neon.tech/",
		);
	});

	it("refuses a non-https invocation URL", () => {
		expect(() => realtimeWebSocketUrl("http://ep-test.example.com/")).toThrow(
			/expected https:/,
		);
	});
});

describe("realtimeRotated", () => {
	it("waits for the revision to move past the one before the rotation", () => {
		expect(realtimeRotated({ enabled: true, pending: false, revision: 3 }, 3)).toBe(
			false,
		);
		expect(realtimeRotated({ enabled: true, pending: true, revision: 4 }, 3)).toBe(false);
		expect(realtimeRotated({ enabled: true, pending: false, revision: 4 }, 3)).toBe(true);
		expect(realtimeRotated({ enabled: true, pending: false }, 3)).toBe(false);
	});
});

describe("requireRealtimeRegion", () => {
	it("accepts every Realtime region and any region without Realtime", () => {
		for (const region of REALTIME_REGIONS) {
			expect(() => requireRealtimeRegion(["postgres", "realtime"], region)).not.toThrow();
		}
		expect(() => requireRealtimeRegion(["postgres"], "aws-sa-east-1")).not.toThrow();
	});

	it("refuses Realtime in a region Neon does not serve it from", () => {
		try {
			requireRealtimeRegion(["realtime"], "aws-sa-east-1");
			expect.unreachable();
		} catch (error) {
			expect(isServiceError(error) && error.code).toBe("invalid_request");
		}
	});
});
