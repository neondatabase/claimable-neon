import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const openSql = (
	connectionString: string,
	options: { connectionTimeoutMillis?: number; max?: number } = {},
): Pool => {
	const pool = new Pool({
		connectionString,
		max: options.max ?? 4,
		connectionTimeoutMillis: options.connectionTimeoutMillis ?? 15_000,
	});
	pool.on("error", (error) => {
		console.error(error);
	});
	return pool;
};

const registrationResponse = z.object({
	identity_assertion: z.string().min(1),
	project: z.object({
		id: z.string().min(1),
		branch_id: z.string().min(1),
		region_id: z.string().min(1),
		expires_at: z.string().datetime(),
	}),
	capabilities: z.array(
		z.object({
			capability: z.string(),
			granted: z.boolean(),
			reason: z.string().optional(),
		}),
	),
});

const tokenResponse = z.object({
	access_token: z.string().min(1),
	token_type: z.literal("Bearer"),
	expires_in: z.number().positive(),
	scope: z.string(),
});

const credentialsResponse = z.object({
	project_id: z.string().min(1),
	branch_id: z.string().min(1),
	database_url: z.string().min(1),
	expires_at: z.string().datetime(),
	services: z.object({
		data_api: z.object({ url: z.string().url() }),
		auth: z.object({
			auth_provider: z.string().min(1),
			base_url: z.string().url(),
			jwks_url: z.string().url(),
			schema_name: z.string().min(1),
			table_name: z.string().min(1),
		}),
	}),
});

const publicAuthCredentialsResponse = z.object({
	project_id: z.string().min(1),
	branch_id: z.string().min(1),
	database_url: z.string().min(1),
	expires_at: z.string().datetime(),
	services: z.object({
		data_api: z.object({ url: z.string().url() }),
		auth: z.object({
			auth_provider: z.string().min(1),
			base_url: z.string().url(),
			jwks_url: z.string().url(),
		}),
	}),
});

const errorResponse = z.object({
	error: z.object({
		code: z.string(),
		origin: z.string(),
		retryable: z.boolean(),
	}),
});

const claimCodeResponse = z.object({
	user_code: z
		.string()
		.regex(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/),
	verification_uri: z.string().url(),
	verification_uri_complete: z.string().url(),
	expires_in: z.number().positive(),
	interval: z.number().positive(),
});

const claimStatusResponse = z.object({
	state: z.literal("pending"),
	expires_at: z.string().datetime(),
	reconciled: z.literal(false),
});

const anonymousTokenResponse = z.object({
	token: z.string().min(1),
	expires_at: z.number().positive(),
});

const baseUrl = (process.env.CLAIMABLE_E2E_BASE_URL ?? "http://localhost:8787").replace(
	/\/+$/,
	"",
);

const json = async (response: Response): Promise<unknown> => {
	const body = await response.json();
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${JSON.stringify(body)}`);
	}
	return body;
};

const postClaimCode = (userCode: string) =>
	fetch(`${baseUrl}/claim`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ user_code: userCode }),
		redirect: "manual",
	});

const assertLiveCodeRedirectsIdempotently = async (
	userCode: string,
	projectId: string,
	databaseUrl: string,
): Promise<void> => {
	const [firstSubmit, overlappingSubmit] = await Promise.all([
		postClaimCode(userCode),
		postClaimCode(userCode),
	]);
	expect(firstSubmit.status).toBe(303);
	expect(overlappingSubmit.status).toBe(303);
	const firstLocation = firstSubmit.headers.get("location");
	const overlappingLocation = overlappingSubmit.headers.get("location");
	if (!firstLocation || !overlappingLocation) {
		throw new Error("Claim redirect omitted Location.");
	}
	expect(overlappingLocation).toBe(firstLocation);
	const replay = await postClaimCode(userCode);
	expect(replay.status).toBe(303);
	expect(replay.headers.get("location")).toBe(firstLocation);

	const sql = openSql(databaseUrl);
	try {
		const started = await sql.query<{ count: number }>(
			`select count(*)::int as count
			from usage_events
			where project_id = $1 and event = 'claim_started'`,
			[projectId],
		);
		expect(started.rows[0]?.count).toBe(1);
	} finally {
		await sql.end();
	}
};

const exchange = async (assertion: string): Promise<string> => {
	const response = await fetch(`${baseUrl}/v1/oauth2/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion,
			resource: `${baseUrl}/`,
		}),
	});
	return tokenResponse.parse(await json(response)).access_token;
};

describe("local Claimable Neon service", () => {
	it("provisions, authorizes, connects, proxies, revokes, and deletes", async () => {
		const invalidBrowserClaim = await fetch(`${baseUrl}/claim`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ user_code: "AAAA-AAAA" }),
		});
		expect(invalidBrowserClaim.ok).toBe(false);
		expect(invalidBrowserClaim.headers.get("content-type")).toContain("text/html");
		expect(await invalidBrowserClaim.text()).toContain("Claim could not continue");

		const registrationBody = await json(
			await fetch(`${baseUrl}/v1/agent/identity`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres", "data_api", "auth", "functions"],
					source: "local_e2e",
				}),
			}),
		);
		expect(registrationBody).not.toHaveProperty("claim");
		const registration = registrationResponse.parse(registrationBody);
		const projectId = registration.project.id;
		const assertion = registration.identity_assertion;
		let cleanupToken: string | undefined;
		let testFailure: unknown;

		try {
			expect(registration.project.region_id).toBe("aws-us-east-2");
			expect(registration.capabilities).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ capability: "postgres", granted: true }),
					expect.objectContaining({ capability: "data_api", granted: true }),
					expect.objectContaining({ capability: "auth", granted: true }),
					expect.objectContaining({
						capability: "functions",
						granted: false,
						reason: "requires_claim",
					}),
				]),
			);

			const accessToken = await exchange(assertion);
			cleanupToken = await exchange(assertion);
			const authorization = { authorization: `Bearer ${accessToken}` };

			const credentials = publicAuthCredentialsResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
						headers: authorization,
					}),
				),
			);
			expect(credentials.project_id).toBe(projectId);

			const personalApiKey = process.env.NEON_API_KEY;
			if (!personalApiKey) {
				throw new Error("NEON_API_KEY is required to assert project membership.");
			}
			// Org keys 404 here ("user-backed requests"); this is the key that would receive the avatar grant.
			const membersResponse = await fetch(
				`https://console.neon.tech/api/v2/projects/${projectId}/members`,
				{
					headers: {
						authorization: `Bearer ${personalApiKey}`,
						accept: "application/json",
					},
				},
			);
			if (!membersResponse.ok) {
				throw new Error(
					`Project members lookup failed with HTTP ${membersResponse.status}: ${await membersResponse.text()}`,
				);
			}
			const membersBody = z
				.object({
					project_members: z.array(
						z.object({
							explicit_project_permission: z.string().nullable().optional(),
						}),
					),
				})
				.parse(await membersResponse.json());
			expect(
				membersBody.project_members.every(
					(member) => member.explicit_project_permission == null,
				),
			).toBe(true);

			const sql = openSql(credentials.database_url, {
				connectionTimeoutMillis: 30_000,
			});
			try {
				await sql.query(`
					create table if not exists claimable_e2e (
						id integer primary key,
						value text not null
					)`);
				await sql.query(`
					insert into claimable_e2e (id, value)
					values (1, 'local-service')
					on conflict (id) do update set value = excluded.value`);
				const { rows } = await sql.query<{ value: string }>(
					"select value from claimable_e2e where id = 1",
				);
				expect(rows[0]?.value).toBe("local-service");
				await sql.query("grant usage on schema public to anonymous");
				await sql.query("grant select on table claimable_e2e to anonymous");
			} finally {
				await sql.end();
			}

			const anonymous = anonymousTokenResponse.parse(
				await json(await fetch(`${credentials.services.auth.base_url}/token/anonymous`)),
			);
			const dataApi = await fetch(
				`${credentials.services.data_api.url}/claimable_e2e?select=id,value&id=eq.1`,
				{
					headers: { authorization: `Bearer ${anonymous.token}` },
				},
			);
			expect(dataApi.status).toBe(200);
			expect(
				z
					.array(z.object({ id: z.number(), value: z.string() }))
					.parse(await dataApi.json()),
			).toEqual([{ id: 1, value: "local-service" }]);

			const proxied = await fetch(`${baseUrl}/v1/projects/${projectId}`, {
				headers: authorization,
			});
			expect(proxied.status).toBe(200);
			const project = z
				.object({
					project: z.object({
						id: z.string(),
						org_id: z.never().optional(),
					}),
				})
				.parse(await proxied.json());
			expect(project.project.id).toBe(projectId);

			const denied = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${registration.project.branch_id}/functions`,
				{ headers: authorization },
			);
			expect(denied.status).toBe(403);
			expect(errorResponse.parse(await denied.json()).error.code).toBe(
				"capability_requires_claim",
			);
			const stateDatabaseUrl = process.env.DATABASE_URL;
			if (!stateDatabaseUrl) {
				throw new Error("DATABASE_URL is required to read usage_events.");
			}
			const stateSql = openSql(stateDatabaseUrl);
			try {
				const deniedUsage = await stateSql.query(
					`select properties
					from usage_events
					where project_id = $1 and event = 'capability_requested'`,
					[projectId],
				);
				expect(deniedUsage.rows).toEqual([
					{
						properties: expect.objectContaining({
							stage: "proxy",
							capability: "functions",
							granted: false,
							reason: "requires_claim",
							method: "GET",
							pattern: "/projects/:projectId/branches/:branchId/functions",
						}),
					},
				]);
			} finally {
				await stateSql.end();
			}

			const claimCode = claimCodeResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
						method: "POST",
						headers: authorization,
					}),
				),
			);
			expect(claimCode.verification_uri_complete).toContain(
				encodeURIComponent(claimCode.user_code),
			);
			const replacementClaim = claimCodeResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
						method: "POST",
						headers: authorization,
					}),
				),
			);
			expect(replacementClaim.user_code).not.toBe(claimCode.user_code);
			const cancelledCode = await fetch(`${baseUrl}/claim`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ user_code: claimCode.user_code }),
				redirect: "manual",
			});
			expect(cancelledCode.ok).toBe(false);
			const claimStatusToken = await exchange(assertion);
			const claimStatus = claimStatusResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
						headers: {
							authorization: `Bearer ${claimStatusToken}`,
						},
					}),
				),
			);
			expect(claimStatus.state).toBe("pending");

			const revoke = await fetch(`${baseUrl}/v1/oauth2/revoke`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					token: accessToken,
					token_type_hint: "access_token",
				}),
			});
			expect(revoke.status).toBe(200);
			const revokedUse = await fetch(`${baseUrl}/v1/projects/${projectId}`, {
				headers: authorization,
			});
			expect(revokedUse.status).toBe(401);

			cleanupToken = claimStatusToken;
			const revokeAssertion = await fetch(`${baseUrl}/v1/oauth2/revoke`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					token: assertion,
					token_type_hint: "identity_assertion",
				}),
			});
			expect(revokeAssertion.status).toBe(200);
			const exchangeAfterRevocation = await fetch(`${baseUrl}/v1/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
					assertion,
					resource: `${baseUrl}/`,
				}),
			});
			expect(exchangeAfterRevocation.status).toBe(400);
			expect(errorResponse.parse(await exchangeAfterRevocation.json()).error.code).toBe(
				"invalid_grant",
			);
		} catch (error) {
			testFailure = error;
		}

		cleanupToken ??= await exchange(assertion);
		const deleted = await fetch(`${baseUrl}/v1/projects/${projectId}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${cleanupToken}` },
		});
		if (deleted.status !== 204) {
			throw new Error(
				`Cleanup failed with HTTP ${deleted.status}: ${await deleted.text()}`,
			);
		}
		if (testFailure) {
			throw testFailure;
		}
	});

	it("enables Auth and the Data API after a postgres-only create", async () => {
		const registrationBody = await json(
			await fetch(`${baseUrl}/v1/agent/identity`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres"],
					source: "local_e2e_additive_services",
				}),
			}),
		);
		const registration = registrationResponse.parse(registrationBody);
		const projectId = registration.project.id;
		const branchId = registration.project.branch_id;
		const assertion = registration.identity_assertion;
		let cleanupToken: string | undefined;
		let testFailure: unknown;

		try {
			const token = await fetch(`${baseUrl}/v1/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
					assertion,
					resource: `${baseUrl}/`,
				}),
			});
			const issued = tokenResponse.parse(await json(token));
			cleanupToken = issued.access_token;
			expect(issued.scope.split(/\s+/)).toEqual(
				expect.arrayContaining(["postgres.read", "auth.configure", "data_api.configure"]),
			);
			expect(issued.scope.split(/\s+/)).not.toContain("data_api.query");

			const authorization = { authorization: `Bearer ${issued.access_token}` };
			const missingAuth = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/auth`,
				{ headers: authorization },
			);
			expect(missingAuth.status).toBe(404);

			const enableAuth = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/auth`,
				{
					method: "POST",
					headers: { ...authorization, "content-type": "application/json" },
					body: JSON.stringify({ auth_provider: "better_auth" }),
				},
			);
			expect(enableAuth.ok).toBe(true);

			const enableDataApi = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/data-api/neondb`,
				{
					method: "POST",
					headers: { ...authorization, "content-type": "application/json" },
					body: JSON.stringify({ auth_provider: "neon_auth" }),
				},
			);
			expect(enableDataApi.ok).toBe(true);

			const credentials = credentialsResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
						headers: authorization,
					}),
				),
			);
			expect(credentials.services.auth.jwks_url).toMatch(/^https:\/\//);
			expect(credentials.services.data_api.url).toMatch(/^https:\/\//);

			const alreadyEnabled = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/auth`,
				{
					method: "POST",
					headers: { ...authorization, "content-type": "application/json" },
					body: JSON.stringify({ auth_provider: "better_auth" }),
				},
			);
			expect(alreadyEnabled.status).toBe(409);

			const credentialsAfterConflict = credentialsResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
						headers: authorization,
					}),
				),
			);
			expect(credentialsAfterConflict.services.auth.jwks_url).toBe(
				credentials.services.auth.jwks_url,
			);
		} catch (error) {
			testFailure = error;
		}

		cleanupToken ??= await exchange(assertion);
		const deleted = await fetch(`${baseUrl}/v1/projects/${projectId}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${cleanupToken}` },
		});
		if (deleted.status !== 204) {
			throw new Error(
				`Cleanup failed with HTTP ${deleted.status}: ${await deleted.text()}`,
			);
		}
		if (testFailure) {
			throw testFailure;
		}
	});

	it("records Auth when Data API provisions neon_auth first", async () => {
		const registrationBody = await json(
			await fetch(`${baseUrl}/v1/agent/identity`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres"],
					source: "local_e2e_data_api_provisions_auth",
				}),
			}),
		);
		const registration = registrationResponse.parse(registrationBody);
		const projectId = registration.project.id;
		const branchId = registration.project.branch_id;
		const assertion = registration.identity_assertion;
		let cleanupToken: string | undefined;
		let testFailure: unknown;

		try {
			const token = await fetch(`${baseUrl}/v1/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
					assertion,
					resource: `${baseUrl}/`,
				}),
			});
			const issued = tokenResponse.parse(await json(token));
			cleanupToken = issued.access_token;
			const authorization = { authorization: `Bearer ${issued.access_token}` };

			const enableDataApi = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/data-api/neondb`,
				{
					method: "POST",
					headers: { ...authorization, "content-type": "application/json" },
					body: JSON.stringify({ auth_provider: "neon_auth" }),
				},
			);
			expect(enableDataApi.status).toBe(201);

			const credentialsBody = await json(
				await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
					headers: authorization,
				}),
			);
			const credentials = publicAuthCredentialsResponse.parse(credentialsBody);
			expect(credentials.services.auth.jwks_url).toMatch(/^https:\/\//);
			expect(credentialsBody).toEqual(
				expect.objectContaining({
					services: expect.objectContaining({
						auth: expect.not.objectContaining({
							secret_server_key: expect.anything(),
						}),
					}),
				}),
			);

			const refreshed = tokenResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/oauth2/token`, {
						method: "POST",
						headers: { "content-type": "application/x-www-form-urlencoded" },
						body: new URLSearchParams({
							grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
							assertion,
							resource: `${baseUrl}/`,
						}),
					}),
				),
			);
			expect(refreshed.scope.split(/\s+/)).toEqual(
				expect.arrayContaining([
					"postgres.read",
					"data_api.query",
					"data_api.configure",
					"auth.configure",
				]),
			);

			const alreadyEnabled = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/auth`,
				{
					method: "POST",
					headers: { ...authorization, "content-type": "application/json" },
					body: JSON.stringify({ auth_provider: "better_auth" }),
				},
			);
			expect(alreadyEnabled.status).toBe(409);

			const credentialsAfterConflict = publicAuthCredentialsResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
						headers: authorization,
					}),
				),
			);
			expect(credentialsAfterConflict.services.auth.jwks_url).toBe(
				credentials.services.auth.jwks_url,
			);
		} catch (error) {
			testFailure = error;
		}

		cleanupToken ??= await exchange(assertion);
		const deleted = await fetch(`${baseUrl}/v1/projects/${projectId}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${cleanupToken}` },
		});
		if (deleted.status !== 204) {
			throw new Error(
				`Cleanup failed with HTTP ${deleted.status}: ${await deleted.text()}`,
			);
		}
		if (testFailure) {
			throw testFailure;
		}
	});

	it("refuses data_api configuration without the data_api capability", async () => {
		const response = await fetch(`${baseUrl}/v1/agent/identity`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "anonymous",
				capabilities: ["postgres"],
				data_api: { auth_provider: "neon_auth" },
				source: "local_e2e_data_api_without_capability",
			}),
		});
		expect(response.status).toBe(400);
		expect(errorResponse.parse(await response.json()).error.code).toBe("invalid_request");
	});

	it("refuses a region_id that does not accept new projects", async () => {
		const response = await fetch(`${baseUrl}/v1/agent/identity`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "anonymous",
				capabilities: ["postgres"],
				region_id: "azure-eastus2",
				source: "local_e2e_invalid_region",
			}),
		});
		expect(response.status).toBe(400);
		const body = z
			.object({ error: z.object({ code: z.string(), message: z.string() }) })
			.parse(await response.json());
		expect(body.error.code).toBe("invalid_request");
		expect(body.error.message).toContain("region_id");
		expect(body.error.message).toContain("aws-eu-central-1");
	});

	it("refuses realtime outside its regions and realtime options without the capability", async () => {
		const outsideRegion = await fetch(`${baseUrl}/v1/agent/identity`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "anonymous",
				capabilities: ["postgres", "realtime"],
				region_id: "aws-us-west-2",
				source: "local_e2e_realtime_region",
			}),
		});
		expect(outsideRegion.status).toBe(400);
		const regionBody = z
			.object({ error: z.object({ code: z.string(), message: z.string() }) })
			.parse(await outsideRegion.json());
		expect(regionBody.error.code).toBe("invalid_request");
		expect(regionBody.error.message).toContain("aws-us-west-2");
		expect(regionBody.error.message).toContain("aws-ap-southeast-1");

		const withoutCapability = await fetch(`${baseUrl}/v1/agent/identity`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "anonymous",
				capabilities: ["postgres"],
				realtime: { allowed_origins: ["http://localhost:3000"] },
				source: "local_e2e_realtime_without_capability",
			}),
		});
		expect(withoutCapability.status).toBe(400);
		expect(errorResponse.parse(await withoutCapability.json()).error.code).toBe(
			"invalid_request",
		);
	});

	it("provisions Realtime at create and rotates its secret when the claim starts", async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) {
			throw new Error("DATABASE_URL is required to read derived_credentials.");
		}
		const orgApiKey = process.env.NEON_ORG_API_KEY;
		if (!orgApiKey) {
			throw new Error("NEON_ORG_API_KEY is required to read Realtime after claim start.");
		}
		const neonApi = async (path: string): Promise<unknown> =>
			json(
				await fetch(`https://console.neon.tech/api/v2${path}`, {
					headers: { authorization: `Bearer ${orgApiKey}`, accept: "application/json" },
				}),
			);
		const realtimeState = z.object({
			enabled: z.boolean(),
			pending: z.boolean(),
			revision: z.number(),
			allowed_origins: z.array(z.string()),
		});
		const realtimeSecret = z.object({ secret: z.string().min(1) });

		const registration = registrationResponse.parse(
			await json(
				await fetch(`${baseUrl}/v1/agent/identity`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						type: "anonymous",
						capabilities: ["postgres", "realtime"],
						realtime: { allowed_origins: ["http://localhost:3000"] },
						source: "local_e2e_realtime",
					}),
				}),
			),
		);
		const projectId = registration.project.id;
		const branchPath = `/projects/${projectId}/branches/${registration.project.branch_id}/realtime`;
		let testFailure: unknown;

		try {
			expect(registration.capabilities).toContainEqual({
				capability: "realtime",
				granted: true,
			});
			const authorization = {
				authorization: `Bearer ${await exchange(registration.identity_assertion)}`,
			};

			const credentials = z
				.object({
					services: z.object({
						realtime: z.object({
							url: z.string().startsWith("wss://"),
							secret: z.string().min(1),
							allowed_origins: z.array(z.string()),
						}),
					}),
				})
				.parse(
					await json(
						await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
							headers: authorization,
						}),
					),
				);
			expect(credentials.services.realtime.allowed_origins).toEqual([
				"http://localhost:3000",
			]);

			const proxiedSecret = realtimeSecret.parse(
				await json(
					await fetch(`${baseUrl}/v1${branchPath}/secret`, { headers: authorization }),
				),
			);
			expect(proxiedSecret.secret).toBe(credentials.services.realtime.secret);
			const before = realtimeState.parse(await neonApi(branchPath));

			const claim = claimCodeResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
						method: "POST",
						headers: authorization,
					}),
				),
			);
			expect((await postClaimCode(claim.user_code)).status).toBe(303);

			const after = realtimeState.parse(await neonApi(branchPath));
			expect(after.enabled).toBe(true);
			expect(after.pending).toBe(false);
			expect(after.revision).toBeGreaterThan(before.revision);
			expect(after.allowed_origins).toEqual(["http://localhost:3000"]);
			const rotated = realtimeSecret.parse(await neonApi(`${branchPath}/secret`));
			expect(rotated.secret).not.toBe(credentials.services.realtime.secret);

			const sql = openSql(databaseUrl);
			try {
				const secrets = await sql.query<{ revoked: boolean }>(
					`select d.revoked_at is not null as revoked
					from derived_credentials d
					join registrations r on r.id = d.registration_id
					where r.neon_project_id = $1 and d.kind = 'realtime_secret'`,
					[projectId],
				);
				expect(secrets.rows.length).toBeGreaterThan(0);
				expect(secrets.rows.every((row) => row.revoked)).toBe(true);
			} finally {
				await sql.end();
			}
		} catch (error) {
			testFailure = error;
		}

		const deleted = await fetch(
			`https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}`,
			{
				method: "DELETE",
				headers: { authorization: `Bearer ${orgApiKey}`, accept: "application/json" },
			},
		);
		if (deleted.status !== 200 && deleted.status !== 204 && deleted.status !== 404) {
			throw new Error(
				`Cleanup failed with HTTP ${deleted.status}: ${await deleted.text()}`,
			);
		}
		if (testFailure) {
			throw testFailure;
		}
	});

	it("refuses a blank project_name", async () => {
		const response = await fetch(`${baseUrl}/v1/agent/identity`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "anonymous",
				capabilities: ["postgres"],
				project_name: "   ",
				source: "local_e2e_blank_project_name",
			}),
		});
		expect(response.status).toBe(400);
		const body = z
			.object({ error: z.object({ code: z.string(), message: z.string() }) })
			.parse(await response.json());
		expect(body.error.code).toBe("invalid_request");
		expect(body.error.message).toContain("project_name");
	});

	it("creates the project in the requested region_id with the requested project_name", async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) {
			throw new Error("DATABASE_URL is required to read usage_events.");
		}
		const registration = registrationResponse.parse(
			await json(
				await fetch(`${baseUrl}/v1/agent/identity`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						type: "anonymous",
						capabilities: ["postgres"],
						region_id: "aws-eu-central-1",
						project_name: "claimable-local-e2e-named",
						source: "local_e2e_region",
					}),
				}),
			),
		);
		const projectId = registration.project.id;
		const accessToken = await exchange(registration.identity_assertion);
		let testFailure: unknown;

		try {
			expect(registration.project.region_id).toBe("aws-eu-central-1");

			const project = z
				.object({ project: z.object({ region_id: z.string(), name: z.string() }) })
				.parse(
					await json(
						await fetch(`${baseUrl}/v1/projects/${projectId}`, {
							headers: { authorization: `Bearer ${accessToken}` },
						}),
					),
				);
			expect(project.project.region_id).toBe("aws-eu-central-1");
			expect(project.project.name).toBe("claimable-local-e2e-named");

			const sql = openSql(databaseUrl);
			try {
				const usage = await sql.query<{ region_id: string | null }>(
					`select properties->>'region_id' as region_id
					from usage_events
					where project_id = $1 and event = 'registration_created'`,
					[projectId],
				);
				expect(usage.rows).toEqual([{ region_id: "aws-eu-central-1" }]);
			} finally {
				await sql.end();
			}
		} catch (error) {
			testFailure = error;
		}

		const deleted = await fetch(`${baseUrl}/v1/projects/${projectId}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${accessToken}` },
		});
		if (deleted.status !== 204) {
			throw new Error(
				`Cleanup failed with HTTP ${deleted.status}: ${await deleted.text()}`,
			);
		}
		if (testFailure) {
			throw testFailure;
		}
	});

	it("creates Data API from identity data_api, deletes, and recreates", async () => {
		const jwksUrl = "https://www.googleapis.com/oauth2/v3/certs";
		const createBody = {
			auth_provider: "external",
			jwks_url: jwksUrl,
		};
		const registrationBody = await json(
			await fetch(`${baseUrl}/v1/agent/identity`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres", "data_api"],
					data_api: createBody,
					source: "local_e2e_data_api_lifecycle",
				}),
			}),
		);
		const registration = registrationResponse.parse(registrationBody);
		const projectId = registration.project.id;
		const branchId = registration.project.branch_id;
		const assertion = registration.identity_assertion;
		let cleanupToken: string | undefined;
		let testFailure: unknown;

		const dataApiCredentials = z.object({
			project_id: z.string().min(1),
			branch_id: z.string().min(1),
			database_url: z.string().min(1),
			expires_at: z.string().datetime(),
			services: z.object({
				data_api: z.object({ url: z.string().url() }).optional(),
			}),
		});

		try {
			const issued = tokenResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/oauth2/token`, {
						method: "POST",
						headers: { "content-type": "application/x-www-form-urlencoded" },
						body: new URLSearchParams({
							grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
							assertion,
							resource: `${baseUrl}/`,
						}),
					}),
				),
			);
			cleanupToken = issued.access_token;
			expect(issued.scope.split(/\s+/)).toContain("data_api.query");
			const authorization = { authorization: `Bearer ${issued.access_token}` };

			const enabledBody = await json(
				await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
					headers: authorization,
				}),
			);
			const enabled = dataApiCredentials.parse(enabledBody);
			expect(enabled.services.data_api?.url).toMatch(/^https:\/\//);
			expect(enabledBody).toEqual(
				expect.objectContaining({
					services: expect.not.objectContaining({ auth: expect.anything() }),
				}),
			);

			const deleted = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/data-api/neondb`,
				{ method: "DELETE", headers: authorization },
			);
			expect(deleted.status).toBe(200);

			const gone = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/data-api/neondb`,
				{ headers: authorization },
			);
			expect(gone.status).toBe(404);

			const afterDelete = dataApiCredentials.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
						headers: authorization,
					}),
				),
			);
			expect(afterDelete.services.data_api).toBeUndefined();

			const refreshed = tokenResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/oauth2/token`, {
						method: "POST",
						headers: { "content-type": "application/x-www-form-urlencoded" },
						body: new URLSearchParams({
							grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
							assertion,
							resource: `${baseUrl}/`,
						}),
					}),
				),
			);
			expect(refreshed.scope.split(/\s+/)).not.toContain("data_api.query");
			expect(refreshed.scope.split(/\s+/)).toContain("data_api.configure");

			const alreadyGone = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/data-api/neondb`,
				{ method: "DELETE", headers: authorization },
			);
			expect([200, 404]).toContain(alreadyGone.status);

			const recreate = await fetch(
				`${baseUrl}/v1/projects/${projectId}/branches/${branchId}/data-api/neondb`,
				{
					method: "POST",
					headers: { ...authorization, "content-type": "application/json" },
					body: JSON.stringify(createBody),
				},
			);
			expect(recreate.ok).toBe(true);

			const recreated = dataApiCredentials.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/credentials`, {
						headers: authorization,
					}),
				),
			);
			expect(recreated.services.data_api?.url).toMatch(/^https:\/\//);
		} catch (error) {
			testFailure = error;
		}

		cleanupToken ??= await exchange(assertion);
		const deleted = await fetch(`${baseUrl}/v1/projects/${projectId}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${cleanupToken}` },
		});
		if (deleted.status !== 204) {
			throw new Error(
				`Cleanup failed with HTTP ${deleted.status}: ${await deleted.text()}`,
			);
		}
		if (testFailure) {
			throw testFailure;
		}
	});

	it("mints a replacement claim code after the transfer window expires", async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) {
			throw new Error("DATABASE_URL is required to expire a claim attempt.");
		}
		const orgApiKey = process.env.NEON_ORG_API_KEY;
		if (!orgApiKey) {
			throw new Error("NEON_ORG_API_KEY is required to delete a frozen project.");
		}

		const registrationBody = await json(
			await fetch(`${baseUrl}/v1/agent/identity`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres"],
					source: "local_e2e_claim_reissue",
				}),
			}),
		);
		const registration = registrationResponse.parse(registrationBody);
		const projectId = registration.project.id;
		const assertion = registration.identity_assertion;
		let testFailure: unknown;

		try {
			const accessToken = await exchange(assertion);
			const authorization = { authorization: `Bearer ${accessToken}` };
			const firstClaim = claimCodeResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
						method: "POST",
						headers: authorization,
					}),
				),
			);
			await assertLiveCodeRedirectsIdempotently(
				firstClaim.user_code,
				projectId,
				databaseUrl,
			);

			const revokedToken = await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
				method: "POST",
				headers: authorization,
			});
			expect(revokedToken.status).toBe(401);

			const statusToken = await exchange(assertion);
			const statusAuthorization = { authorization: `Bearer ${statusToken}` };
			const liveCeremony = await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
				method: "POST",
				headers: statusAuthorization,
			});
			expect(liveCeremony.status).toBe(409);
			expect(errorResponse.parse(await liveCeremony.json()).error.code).toBe(
				"claim_in_progress",
			);

			const expireSql = openSql(databaseUrl);
			try {
				await expireSql.query(
					`update claim_attempts
					set expires_at = now() - interval '1 second'
					where state = 'pending'
						and registration_id = (
							select id from registrations where neon_project_id = $1
						)`,
					[projectId],
				);
			} finally {
				await expireSql.end();
			}

			const reissued = claimCodeResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
						method: "POST",
						headers: statusAuthorization,
					}),
				),
			);
			expect(reissued.user_code).not.toBe(firstClaim.user_code);

			const expiredCode = await postClaimCode(firstClaim.user_code);
			expect(expiredCode.ok).toBe(false);

			const replacementBrowser = await postClaimCode(reissued.user_code);
			expect(replacementBrowser.status).toBe(303);
			const location = replacementBrowser.headers.get("location");
			if (!location) {
				throw new Error("Replacement claim redirect omitted Location.");
			}
			expect(new URL(location).searchParams.get("p")).toBe(projectId);
			expect(new URL(location).searchParams.get("tr")).toBeTruthy();
		} catch (error) {
			testFailure = error;
		}

		const deleted = await fetch(
			`https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}`,
			{
				method: "DELETE",
				headers: {
					authorization: `Bearer ${orgApiKey}`,
					accept: "application/json",
				},
			},
		);
		if (deleted.status !== 200 && deleted.status !== 204 && deleted.status !== 404) {
			throw new Error(
				`Cleanup failed with HTTP ${deleted.status}: ${await deleted.text()}`,
			);
		}
		if (testFailure) {
			throw testFailure;
		}
	});

	it("returns not_found when a human claims a project already deleted from the holding org", async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) {
			throw new Error("DATABASE_URL is required to assert claim_missing_project.");
		}
		const orgApiKey = process.env.NEON_ORG_API_KEY;
		if (!orgApiKey) {
			throw new Error("NEON_ORG_API_KEY is required to delete the Neon project.");
		}

		const registrationBody = await json(
			await fetch(`${baseUrl}/v1/agent/identity`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres"],
					source: "local_e2e_missing_project",
				}),
			}),
		);
		const registration = registrationResponse.parse(registrationBody);
		const projectId = registration.project.id;
		const assertion = registration.identity_assertion;
		let testFailure: unknown;

		try {
			const accessToken = await exchange(assertion);
			const statusBeforeClaim = await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
				headers: { authorization: `Bearer ${accessToken}` },
			});
			expect(statusBeforeClaim.status).toBe(404);
			const claim = claimCodeResponse.parse(
				await json(
					await fetch(`${baseUrl}/v1/projects/${projectId}/claim`, {
						method: "POST",
						headers: { authorization: `Bearer ${accessToken}` },
					}),
				),
			);

			const deleted = await fetch(
				`https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}`,
				{
					method: "DELETE",
					headers: {
						authorization: `Bearer ${orgApiKey}`,
						accept: "application/json",
					},
				},
			);
			if (deleted.status !== 200 && deleted.status !== 204 && deleted.status !== 404) {
				throw new Error(
					`Holding-org delete failed with HTTP ${deleted.status}: ${await deleted.text()}`,
				);
			}

			const browserClaim = await fetch(`${baseUrl}/claim`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ user_code: claim.user_code }),
				redirect: "manual",
			});
			expect(browserClaim.status).toBe(404);
			expect(browserClaim.headers.get("content-type")).toContain("text/html");
			expect(await browserClaim.text()).toContain(
				"This claimable project no longer exists.",
			);

			const sql = openSql(databaseUrl);
			try {
				const { rows } = await sql.query<{
					event: string;
					properties: { reason?: string };
				}>(
					`select event, properties
					from usage_events
					where project_id = $1
						and event = 'claim_missing_project'
					order by created_at desc
					limit 1`,
					[projectId],
				);
				expect(rows[0]?.event).toBe("claim_missing_project");
				expect(rows[0]?.properties.reason).toBe("deleted");

				const failures = await sql.query<{
					source: string | null;
					properties: { stage?: string; reason?: string };
				}>(
					`select source, properties
					from usage_events
					where project_id = $1
						and event = 'claim_failed'
					order by created_at`,
					[projectId],
				);
				expect(failures.rows).toEqual([
					{
						source: "local_e2e_missing_project",
						properties: {
							source: "local_e2e_missing_project",
							stage: "status",
							reason: "not_found",
						},
					},
					{
						source: "local_e2e_missing_project",
						properties: {
							source: "local_e2e_missing_project",
							stage: "code_submit",
							reason: "not_found",
						},
					},
				]);
			} finally {
				await sql.end();
			}
		} catch (error) {
			testFailure = error;
		}

		const sql = openSql(databaseUrl);
		try {
			await sql.query("delete from registrations where neon_project_id = $1", [
				projectId,
			]);
		} finally {
			await sql.end();
		}
		if (testFailure) {
			throw testFailure;
		}
	});
});
