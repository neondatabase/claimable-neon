import { describe, expect, it } from "vitest";

import { ServiceError } from "../lib/errors/errors.ts";
import { provisioningErrorAfterCleanup } from "../lib/neon/provisioning.ts";

const message = "Neon Auth already exists for this branch";
const duplicateAuth = new ServiceError("upstream_error", message, {
	upstreamStatus: 409,
	upstreamRequestId: "upstream",
	retryable: false,
	details: { message },
});

describe("provisioningErrorAfterCleanup", () => {
	it("tells callers to retry after removing the temporary project", () => {
		const error = provisioningErrorAfterCleanup(duplicateAuth, "project", []);
		expect(error.status).toBe(502);
		expect(error.cause).toBe(duplicateAuth);
		expect(error.toBody("request").error).toEqual({
			code: "upstream_error",
			origin: "upstream",
			message: `${message}. The temporary project was removed. Retry the same create request.`,
			retryable: true,
			request_id: "request",
			upstream_status: 409,
			upstream_request_id: "upstream",
			details: { message },
		});
	});

	it.each(["registration", "project key", "project"])(
		"reports incomplete cleanup if removing the %s failed",
		(resource) => {
			const failures = [`${resource}: unavailable`];
			const error = provisioningErrorAfterCleanup(duplicateAuth, "project", failures);
			expect(error.cause).toBe(duplicateAuth);
			expect(error.toBody("request").error).toMatchObject({
				code: "internal_error",
				message: "Provisioning failed and cleanup was incomplete.",
				retryable: false,
				details: { cleanup_failures: failures },
			});
		},
	);

	it("keeps the original error without a project or for other failures", () => {
		expect(provisioningErrorAfterCleanup(duplicateAuth, undefined, [])).toBe(
			duplicateAuth,
		);
		for (const error of [
			new ServiceError("upstream_error", "Another conflict", { upstreamStatus: 409 }),
			new ServiceError("internal_error", message),
			new ServiceError("upstream_error", message, { origin: "proxy" }),
		]) {
			expect(provisioningErrorAfterCleanup(error, "project", [])).toBe(error);
		}
	});
});
