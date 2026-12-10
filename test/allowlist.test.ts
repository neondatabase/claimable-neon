import { describe, expect, it } from "vitest";

import { isServiceError } from "../lib/errors/errors.ts";
import {
	OPERATIONS,
	STRIPPED_REQUEST_HEADERS,
	canonicalizePath,
	matchOperation,
	projectResponse,
	shouldRelayUpstreamStatus,
} from "../lib/proxy/allowlist.ts";

const bodyFor = (method: string, pattern: string) => {
	const operation = OPERATIONS.find(
		(candidate) => candidate.method === method && candidate.pattern === pattern,
	);
	if (!operation) throw new Error(`No operation for ${method} ${pattern}`);
	return operation.body;
};

describe("canonicalizePath", () => {
	it("collapses duplicate and trailing slashes", () => {
		expect(canonicalizePath("//projects//abc/")).toBe("/projects/abc");
	});

	it("percent-decodes before matching", () => {
		expect(canonicalizePath("/projects/%61%62%63")).toBe("/projects/abc");
	});

	it("refuses traversal rather than resolving it", () => {
		expect(() => canonicalizePath("/projects/abc/../def")).toThrow(/traversal/i);
	});

	// A traversal hidden in percent-encoding is the same attack; decoding first is what makes
	// this catchable at all.
	it("refuses traversal that only appears after decoding", () => {
		expect(() => canonicalizePath("/projects/abc/%2e%2e/def")).toThrow(/traversal/i);
	});

	it("refuses a null byte", () => {
		expect(() => canonicalizePath("/projects/abc%00")).toThrow(/null byte/i);
	});

	it("refuses invalid percent-encoding", () => {
		expect(() => canonicalizePath("/projects/%zz")).toThrow(/percent-encoding/i);
	});
});

describe("matchOperation", () => {
	it("matches a read and extracts params", () => {
		const matched = matchOperation(
			"GET",
			"/projects/proj-1/branches/br-2/data-api/neondb",
		);
		expect(matched?.params).toEqual({
			projectId: "proj-1",
			branchId: "br-2",
			databaseName: "neondb",
		});
	});

	it("allows branch-scoped endpoint discovery used by connection-string and psql", () => {
		const matched = matchOperation("GET", "/projects/proj-1/branches/br-2/endpoints");
		expect(matched?.params).toEqual({
			projectId: "proj-1",
			branchId: "br-2",
		});
	});

	it("marks revealed role passwords for derived-credential tracking", () => {
		const matched = matchOperation(
			"GET",
			"/projects/proj-1/branches/br-2/roles/neondb_owner/reveal_password",
		);
		expect(matched?.operation.derivedCredential).toBe("role_password");
		expect(matched?.params.roleName).toBe("neondb_owner");
	});

	it("does not match a route outside the allowlist", () => {
		expect(matchOperation("GET", "/projects")).toBeNull();
		expect(matchOperation("POST", "/projects")).toBeNull();
		expect(matchOperation("DELETE", "/projects/proj-1")).toBeNull();
		expect(matchOperation("GET", "/users/me")).toBeNull();
		expect(matchOperation("POST", "/api_keys")).toBeNull();
		expect(matchOperation("GET", "/organizations/org-1")).toBeNull();
	});

	it("does not match the right path with the wrong method", () => {
		// Creating a branch is not allowed even though listing them is.
		expect(matchOperation("POST", "/projects/proj-1/branches")).toBeNull();
		// Deleting a project shares its path with reading one.
		expect(matchOperation("GET", "/projects/proj-1")).not.toBeNull();
		expect(matchOperation("DELETE", "/projects/proj-1")).toBeNull();
	});

	it("does not match a longer path that starts with an allowed one", () => {
		expect(
			matchOperation("GET", "/projects/proj-1/branches/br-2/databases/extra"),
		).toBeNull();
	});

	it("matches through a non-canonical path", () => {
		expect(matchOperation("GET", "//projects//proj-1//branches")).not.toBeNull();
	});

	it("propagates a canonicalization refusal as a ServiceError", () => {
		try {
			matchOperation("GET", "/projects/../secrets");
			expect.unreachable("should have thrown");
		} catch (error) {
			expect(isServiceError(error)).toBe(true);
		}
	});
});

describe("shouldRelayUpstreamStatus", () => {
	it("relays Auth and Data API missing and already-enabled statuses", () => {
		expect(
			shouldRelayUpstreamStatus(
				{ method: "GET", pattern: "/projects/:projectId/branches/:branchId/auth" },
				404,
			),
		).toBe(true);
		expect(
			shouldRelayUpstreamStatus(
				{
					method: "GET",
					pattern: "/projects/:projectId/branches/:branchId/data-api/:databaseName",
				},
				404,
			),
		).toBe(true);
		expect(
			shouldRelayUpstreamStatus(
				{ method: "POST", pattern: "/projects/:projectId/branches/:branchId/auth" },
				409,
			),
		).toBe(true);
		expect(
			shouldRelayUpstreamStatus(
				{
					method: "POST",
					pattern: "/projects/:projectId/branches/:branchId/data-api/:databaseName",
				},
				409,
			),
		).toBe(true);
		expect(
			shouldRelayUpstreamStatus(
				{
					method: "DELETE",
					pattern: "/projects/:projectId/branches/:branchId/data-api/:databaseName",
				},
				404,
			),
		).toBe(true);
	});

	it("relays Realtime 404s and the Postgres version 400 as the caller's statuses", () => {
		const realtime = {
			method: "GET",
			pattern: "/projects/:projectId/branches/:branchId/realtime",
		} as const;
		const secret = { ...realtime, pattern: `${realtime.pattern}/secret` };
		expect(shouldRelayUpstreamStatus(realtime, 404)).toBe(true);
		expect(shouldRelayUpstreamStatus(secret, 404)).toBe(true);
		expect(shouldRelayUpstreamStatus({ ...realtime, method: "POST" }, 404)).toBe(true);
		expect(shouldRelayUpstreamStatus({ ...realtime, method: "POST" }, 400)).toBe(true);
		expect(shouldRelayUpstreamStatus({ ...realtime, method: "POST" }, 401)).toBe(false);
		expect(shouldRelayUpstreamStatus({ ...realtime, method: "DELETE" }, 404)).toBe(true);
		expect(shouldRelayUpstreamStatus({ ...realtime, method: "DELETE" }, 400)).toBe(false);
	});

	it("does not relay other statuses or routes", () => {
		expect(
			shouldRelayUpstreamStatus(
				{ method: "GET", pattern: "/projects/:projectId/branches/:branchId/auth" },
				401,
			),
		).toBe(false);
		expect(
			shouldRelayUpstreamStatus({ method: "GET", pattern: "/projects/:projectId" }, 404),
		).toBe(false);
		expect(
			shouldRelayUpstreamStatus(
				{ method: "POST", pattern: "/projects/:projectId/branches/:branchId/auth" },
				404,
			),
		).toBe(false);
		expect(
			shouldRelayUpstreamStatus(
				{
					method: "DELETE",
					pattern: "/projects/:projectId/branches/:branchId/data-api/:databaseName",
				},
				409,
			),
		).toBe(false);
	});
});

describe("request body validation", () => {
	it("rejects unknown fields rather than stripping them", () => {
		const schema = bodyFor("POST", "/projects/:projectId/branches/:branchId/auth");
		const result = schema?.safeParse({
			auth_provider: "better_auth",
			send_email: true,
		});
		expect(result?.success).toBe(false);
	});

	// The 72-hour clock is the product. A caller extending it would be granting itself a
	// longer-lived resource on Neon's bill.
	it("refuses to let a branch update touch expires_at", () => {
		const schema = bodyFor("PATCH", "/projects/:projectId/branches/:branchId");
		expect(
			schema?.safeParse({ branch: { expires_at: "2030-01-01T00:00:00Z" } }).success,
		).toBe(false);
		expect(schema?.safeParse({ branch: { name: "main" } }).success).toBe(true);
	});

	it("refuses the endpoint fields that are not autoscaling", () => {
		const schema = bodyFor("PATCH", "/projects/:projectId/endpoints/:endpointId");
		for (const field of [
			{ branch_id: "br-other" },
			{ provisioner: "k8s-neonvm" },
			{ passwordless_access: true },
			{ disabled: false },
		]) {
			expect(schema?.safeParse({ endpoint: field }).success).toBe(false);
		}
		expect(schema?.safeParse({ endpoint: { autoscaling_limit_max_cu: 1 } }).success).toBe(
			true,
		);
	});

	it("caps autoscaling rather than accepting any value", () => {
		const schema = bodyFor("PATCH", "/projects/:projectId/endpoints/:endpointId");
		expect(
			schema?.safeParse({ endpoint: { autoscaling_limit_max_cu: 64 } }).success,
		).toBe(false);
	});

	it("never accepts a public bucket", () => {
		const schema = bodyFor("POST", "/projects/:projectId/branches/:branchId/buckets");
		expect(
			schema?.safeParse({ name: "uploads", access_level: "public_read" }).success,
		).toBe(false);
		expect(schema?.safeParse({ name: "uploads", access_level: "private" }).success).toBe(
			true,
		);
	});

	it("accepts neon.ts Data API create fields and refuses add_default_grants", () => {
		const schema = bodyFor(
			"POST",
			"/projects/:projectId/branches/:branchId/data-api/:databaseName",
		);
		expect(schema?.safeParse({ auth_provider: "neon_auth" }).success).toBe(true);
		expect(
			schema?.safeParse({
				auth_provider: "external",
				jwks_url: "https://idp.example.com/.well-known/jwks.json",
			}).success,
		).toBe(true);
		expect(
			schema?.safeParse({ jwks_url: "http://169.254.169.254/latest/meta-data/" }).success,
		).toBe(false);
		expect(
			schema?.safeParse({
				auth_provider: "neon_auth",
				add_default_grants: true,
			}).success,
		).toBe(false);
	});

	it("accepts settings-only Data API updates", () => {
		const schema = bodyFor(
			"PATCH",
			"/projects/:projectId/branches/:branchId/data-api/:databaseName",
		);
		expect(schema?.safeParse({ settings: { db_max_rows: 50 } }).success).toBe(true);
		expect(schema?.safeParse({ auth_provider: "neon_auth" }).success).toBe(false);
		expect(
			schema?.safeParse({
				jwks_url: "https://idp.example.com/.well-known/jwks.json",
			}).success,
		).toBe(false);
	});

	it("matches Data API delete", () => {
		const matched = matchOperation(
			"DELETE",
			"/projects/proj-1/branches/br-2/data-api/neondb",
		);
		expect(matched?.operation.scope).toBe("data_api.configure");
		expect(matched?.params).toEqual({
			projectId: "proj-1",
			branchId: "br-2",
			databaseName: "neondb",
		});
	});

	it("allows the Realtime routes neon deploy and neon env pull use", () => {
		const branch = "/projects/proj-1/branches/br-2/realtime";
		expect(matchOperation("GET", branch)?.operation.scope).toBeNull();
		expect(matchOperation("DELETE", branch)?.operation.scope).toBe("realtime.configure");
		const secret = matchOperation("GET", `${branch}/secret`)?.operation;
		expect(secret?.scope).toBe("realtime.configure");
		expect(secret?.derivedCredential).toBe("realtime_secret");
		expect(matchOperation("POST", `${branch}/rotate_secret`)).toBeNull();
	});

	it("accepts Realtime allowed origins and refuses anything else", () => {
		const schema = bodyFor("POST", "/projects/:projectId/branches/:branchId/realtime");
		expect(schema?.safeParse({}).success).toBe(true);
		expect(
			schema?.safeParse({ allowed_origins: ["https://app.example.com", "*"] }).success,
		).toBe(true);
		expect(
			schema?.safeParse({ allowed_origins: ["https://app.example.com/"] }).success,
		).toBe(false);
		expect(
			schema?.safeParse({ allowed_origins: Array(17).fill("https://a.example.com") })
				.success,
		).toBe(false);
		expect(schema?.safeParse({ rotate_secret: true }).success).toBe(false);
	});

	it("does not mint or revoke branch credentials before claim", () => {
		expect(
			matchOperation("POST", "/projects/project/branches/branch/credentials"),
		).toBeNull();
		expect(
			matchOperation("DELETE", "/projects/project/branches/branch/credentials/token"),
		).toBeNull();
	});
});

describe("operation table invariants", () => {
	it("has no duplicate method+pattern pairs", () => {
		const keys = OPERATIONS.map((op) => `${op.method} ${op.pattern}`);
		expect(new Set(keys).size).toBe(keys.length);
	});

	it("never allows a write without a scope requirement", () => {
		for (const op of OPERATIONS) {
			if (op.method === "GET") continue;
			expect(op.scope, `${op.method} ${op.pattern}`).not.toBeNull();
		}
	});

	it("only reaches project-scoped paths", () => {
		for (const op of OPERATIONS) {
			expect(op.pattern.startsWith("/projects/:projectId")).toBe(true);
		}
	});

	it("strips the caller's authorization header", () => {
		expect(STRIPPED_REQUEST_HEADERS).toContain("authorization");
	});
});

describe("projectResponse", () => {
	it("keeps only the listed fields", () => {
		expect(
			projectResponse({ id: "p", name: "n", org_id: "org-secret" }, ["id", "name"]),
		).toEqual({ id: "p", name: "n" });
	});

	it("omits the owning organization from a project read", () => {
		const operation = OPERATIONS.find(
			(op) => op.method === "GET" && op.pattern === "/projects/:projectId",
		);
		expect(operation?.project).toBeDefined();
		expect(operation?.project).not.toContain("org_id");
		expect(
			projectResponse(
				{
					project: {
						id: "p",
						name: "n",
						org_id: "org-secret",
					},
				},
				operation?.project ?? [],
			),
		).toEqual({ project: { id: "p", name: "n" } });
	});

	it("passes non-objects through untouched", () => {
		expect(projectResponse(null, ["id"])).toBeNull();
		expect(projectResponse("text", ["id"])).toBe("text");
	});
});
