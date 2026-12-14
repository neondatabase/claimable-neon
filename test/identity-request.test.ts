import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createAnalytics } from "../lib/analytics/analytics.ts";
import { createApp } from "../lib/app/app.ts";
import { loadConfig } from "../lib/config/config.ts";
import { PROXY_SECRET_HEADER } from "../lib/edge/secret.ts";
import { NeonClient } from "../lib/neon/client.ts";
import { connect } from "../lib/store/store.ts";
import { exportSigningKey, generateSigningKey } from "../lib/tokens/keys.ts";
import { isWellFormedText } from "../lib/validation/well-formed-text.ts";

// Nothing listens on these hosts: a request that gets past validation fails instead of
// provisioning anything.
const unreachableDatabase = "postgresql://127.0.0.1:1/claimable";
const unreachableNeonApi = "http://127.0.0.1:1/api/v2";
const proxySecret = "proxy-secret";
const signingKey = await generateSigningKey();

const config = loadConfig({
	PUBLIC_ORIGIN: "https://claimable.neon.tech",
	DATABASE_URL: unreachableDatabase,
	NEON_API_KEY: "napi_service_user",
	NEON_ORG_API_KEY: "napi_org",
	NEON_ORG_ID: "org-test",
	NEON_API_HOST: unreachableNeonApi,
	TOKEN_SIGNING_KEY: await exportSigningKey(signingKey),
	KEY_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
	PROXY_SHARED_SECRET: proxySecret,
});
const sql = connect(config.databaseUrl);
const app = createApp({
	config,
	sql,
	signingKey,
	orgClient: new NeonClient({
		apiKey: config.neonOrgApiKey,
		baseUrl: config.neonApiHost,
	}),
	personalClient: new NeonClient({
		apiKey: config.neonApiKey,
		baseUrl: config.neonApiHost,
	}),
	analytics: createAnalytics(undefined),
});

afterAll(async () => {
	await sql.end();
});

const errorBody = z.object({
	error: z.object({ code: z.string(), message: z.string() }),
});

const post = (body: string) =>
	app.request("/v1/agent/identity", {
		method: "POST",
		headers: { "content-type": "application/json", [PROXY_SECRET_HEADER]: proxySecret },
		body,
	});

const register = (body: unknown) => post(JSON.stringify(body));

describe("POST /v1/agent/identity", () => {
	it.each([
		["source", { type: "anonymous", source: "cli\u0000" }],
		["capabilities", { type: "anonymous", capabilities: ["postgres", "auth\u0000"] }],
	])("refuses a null character in %s before provisioning", async (field, body) => {
		const response = await register(body);
		expect(response.status).toBe(400);
		const { error } = errorBody.parse(await response.json());
		expect(error.code).toBe("invalid_request");
		expect(error.message).toContain(`${field}: Must not contain a null character`);
	});

	// The escapes stay JSON text: a JS string with a lone surrogate would be sent as U+FFFD.
	it.each([
		["a lone high surrogate", String.raw`"agent \ud83d"`],
		["a lone low surrogate", String.raw`"\ude00 agent"`],
	])("refuses a source with %s before provisioning", async (_, source) => {
		const response = await post(`{"type":"anonymous","source":${source}}`);
		expect(response.status).toBe(400);
		const { error } = errorBody.parse(await response.json());
		expect(error.code).toBe("invalid_request");
		expect(error.message).toContain(
			"source: Expected text without unpaired UTF-16 surrogates.",
		);
	});

	it("refuses Realtime outside the Realtime regions before provisioning", async () => {
		const response = await register({
			type: "anonymous",
			capabilities: ["postgres", "realtime"],
			region_id: "aws-us-west-2",
		});
		expect(response.status).toBe(400);
		const { error } = errorBody.parse(await response.json());
		expect(error.code).toBe("invalid_request");
		expect(error.message).toBe(
			"Realtime is not available in aws-us-west-2. Pick one of: aws-us-east-2, aws-us-east-1, aws-eu-central-1, aws-ap-southeast-1.",
		);
	});

	it("refuses realtime options without the realtime capability", async () => {
		const response = await register({
			type: "anonymous",
			capabilities: ["postgres"],
			realtime: { allowed_origins: ["https://app.example.com"] },
		});
		expect(response.status).toBe(400);
		const { error } = errorBody.parse(await response.json());
		expect(error.message).toBe(
			"realtime configuration requires the realtime capability.",
		);
	});

	it("refuses an allowed origin with a path before provisioning", async () => {
		const response = await register({
			type: "anonymous",
			capabilities: ["realtime"],
			realtime: { allowed_origins: ["https://app.example.com/chat"] },
		});
		expect(response.status).toBe(400);
		const { error } = errorBody.parse(await response.json());
		expect(error.message).toContain("realtime.allowed_origins.0");
	});

	it("passes a Realtime body the neon CLI sends through validation", async () => {
		const response = await register({
			type: "anonymous",
			capabilities: ["postgres", "realtime"],
			source: "neon_cli",
			region_id: "aws-eu-central-1",
			realtime: { allowed_origins: ["http://localhost:3000", "*"] },
		});
		const { error } = errorBody.parse(await response.json());
		expect(error.code).not.toBe("invalid_request");
	});

	it("passes a body the neon CLI sends through validation", async () => {
		const response = await register({
			type: "anonymous",
			capabilities: ["postgres"],
			source: "neon_cli",
		});
		const { error } = errorBody.parse(await response.json());
		expect(error.code).not.toBe("invalid_request");
	});
});

describe("isWellFormedText", () => {
	it.each(["raw_api", "neon-cli", "agent 😀"])("accepts %s", (source) => {
		expect(isWellFormedText(source)).toBe(true);
	});
});
