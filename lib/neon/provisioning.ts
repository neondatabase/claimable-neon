import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";

import type { Capability } from "../capabilities/capabilities.ts";
import type { Config } from "../config/config.ts";
import { ServiceError, toServiceError } from "../errors/errors.ts";
import {
	type DataApiCreateBody,
	dataApiCreateRequestsNeonAuth,
	serviceProvisioning,
} from "../proxy/data-api-body.ts";
import type { RealtimeOptionsBody } from "../proxy/realtime-body.ts";
import type { NeonClient } from "./client.ts";
import type { RegionId } from "./regions.ts";

const operation = z.object({
	id: z.string().min(1),
	status: z.enum([
		"scheduling",
		"running",
		"finished",
		"failed",
		"error",
		"cancelling",
		"cancelled",
		"skipped",
	]),
	error: z.string().optional(),
});

const createdProject = z.object({
	project: z.object({ id: z.string().min(1) }),
});

const createProjectResponse = createdProject.extend({
	branch: z.object({ id: z.string().min(1) }),
	roles: z.array(z.object({ name: z.string().min(1) })).min(1),
	databases: z.array(z.object({ name: z.string().min(1) })).min(1),
	endpoints: z.array(z.object({ id: z.string().min(1) })).min(1),
	operations: z.array(operation),
});

const operationResponse = z.object({ operation });
const projectRole = z.object({
	name: z.string().min(1),
	authentication_method: z.enum(["password", "oauth", "no_login"]).optional(),
	updated_at: z.string().min(1),
});
const roleOperationsResponse = z.object({
	role: projectRole,
	operations: z.array(operation),
});
const rolesResponse = z.object({
	roles: z.array(projectRole),
});
const endpointsResponse = z.object({
	endpoints: z.array(
		z.object({
			id: z.string().min(1),
			branch_id: z.string().min(1),
		}),
	),
});
const endpointOperationsResponse = z.object({
	operations: z.array(operation),
});

const apiKeyResponse = z.object({
	id: z.number().int(),
	key: z.string().min(1),
	project_id: z.string().min(1),
});

const authCredential = z.object({
	auth_provider: z.string().min(1),
	base_url: z.string().url(),
	jwks_url: z.string().url(),
	schema_name: z.string().min(1),
	table_name: z.string().min(1),
});

const dataApiCredential = z.object({
	url: z.string().url(),
});

// A Data API create picks the Neon Auth provider from a Neon feature flag, so check it here.
const authCredentialPublic = z.object({
	auth_provider: z.literal("better_auth"),
	base_url: z.string().url(),
	jwks_url: z.string().url(),
});

export const parseAuthServiceCredential = (data: unknown) =>
	parseUpstream(authCredential, data, "enabling Managed Better Auth");

export const parseDataApiServiceCredential = (data: unknown) =>
	parseUpstream(dataApiCredential, data, "enabling the Neon Data API");

export const parseAuthServiceCredentialPublic = (data: unknown) =>
	parseUpstream(authCredentialPublic, data, "reading Managed Better Auth");

const realtimeStateResponse = z.object({
	enabled: z.boolean(),
	pending: z.boolean(),
	invocation_url: z.string().url().optional(),
	revision: z.number().int().optional(),
	allowed_origins: z.array(z.string()).optional(),
});

const realtimeSecretResponse = z.object({
	secret: z.string().min(1),
	pending: z.boolean(),
});

export type RealtimeState = z.infer<typeof realtimeStateResponse>;

export type RealtimeServiceCredential = {
	url: string;
	secret: string;
	allowed_origins: string[];
};

const transferRequestResponse = z.object({
	id: z.string().min(1),
	project_id: z.string().min(1),
	expires_at: z.string().datetime(),
});

const projectOwnerResponse = z.object({
	project: z.object({
		id: z.string().min(1),
		org_id: z.string().min(1).optional(),
	}),
});

const parseUpstream = <T>(schema: z.ZodType<T>, value: unknown, operation: string): T => {
	const parsed = schema.safeParse(value);
	if (!parsed.success) {
		throw new ServiceError(
			"upstream_error",
			`Neon returned an unexpected response while ${operation}.`,
			{
				origin: "upstream",
				details: parsed.error.flatten(),
			},
		);
	}
	return parsed.data;
};

const pathSegment = (value: string): string => encodeURIComponent(value);
const OPERATION_POLL_INTERVAL_MS = 250;
const OPERATION_TIMEOUT_MS = 60_000;
const FAILED_OPERATION_STATUSES = new Set(["failed", "error", "cancelled", "skipped"]);

const waitForProjectOperations = async (
	client: NeonClient,
	projectId: string,
	initialOperations: readonly z.infer<typeof operation>[],
	timeoutMs = OPERATION_TIMEOUT_MS,
): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	const pending = new Set(
		initialOperations.filter((item) => item.status !== "finished").map((item) => item.id),
	);

	while (pending.size > 0) {
		if (Date.now() >= deadline) {
			throw new ServiceError(
				"upstream_error",
				"Timed out waiting for Neon to initialize the claimable project.",
				{ origin: "upstream" },
			);
		}

		for (const operationId of pending) {
			const response = await client.get(
				`/projects/${pathSegment(projectId)}/operations/${pathSegment(operationId)}`,
			);
			const current = parseUpstream(
				operationResponse,
				response.data,
				"waiting for project initialization",
			).operation;
			if (current.status === "finished") {
				pending.delete(operationId);
			} else if (FAILED_OPERATION_STATUSES.has(current.status)) {
				throw new ServiceError(
					"upstream_error",
					`Neon project initialization ended with status "${current.status}".`,
					{
						origin: "upstream",
						details: {
							operation_id: current.id,
							status: current.status,
							error: current.error,
						},
					},
				);
			}
		}

		if (pending.size > 0) {
			await setTimeout(OPERATION_POLL_INTERVAL_MS);
		}
	}
};

export type ProvisionedProject = {
	projectId: string;
	branchId: string;
	regionId: RegionId;
	databaseName: string;
	roleName: string;
	endpointId: string;
};

export type MintedProjectKey = {
	id: number;
	key: string;
};

export type ProvisionedServiceCredentials = {
	auth?: z.infer<typeof authCredential> | z.infer<typeof authCredentialPublic>;
	data_api?: z.infer<typeof dataApiCredential>;
	realtime?: RealtimeServiceCredential;
};

export type ProjectTransferRequest = {
	id: string;
	expiresAt: Date;
};

export const createClaimableProject = async (
	client: NeonClient,
	config: Config,
	requested: { regionId: RegionId | undefined; projectName: string | undefined },
	options: { operationTimeoutMs?: number } = {},
): Promise<ProvisionedProject> => {
	const regionId = requested.regionId ?? config.neonRegionId;
	const name =
		requested.projectName ??
		`${config.projectNamePrefix}-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const response = await client.post("/projects", {
		project: {
			name,
			org_id: config.neonOrgId,
			region_id: regionId,
			pg_version: config.neonPgVersion,
			store_passwords: true,
			branch: {
				name: "main",
				database_name: config.projectDatabaseName,
				role_name: config.projectRoleName,
			},
			default_endpoint_settings: {
				autoscaling_limit_min_cu: 0.25,
				autoscaling_limit_max_cu: 1,
			},
			settings: {
				quota: {
					logical_size_bytes: config.projectLogicalSizeBytes,
					data_transfer_bytes: config.projectDataTransferBytes,
				},
			},
		},
	});
	const projectId = parseUpstream(
		createdProject,
		response.data,
		"creating a claimable project",
	).project.id;
	try {
		const created = parseUpstream(
			createProjectResponse,
			response.data,
			"creating a claimable project",
		);
		const role = created.roles[0];
		const database = created.databases[0];
		const endpoint = created.endpoints[0];
		if (!role || !database || !endpoint) {
			throw new ServiceError(
				"upstream_error",
				"Neon created a project without its default database resources.",
				{ origin: "upstream" },
			);
		}
		await waitForProjectOperations(
			client,
			projectId,
			created.operations,
			options.operationTimeoutMs,
		);
		return {
			projectId,
			branchId: created.branch.id,
			regionId,
			databaseName: database.name,
			roleName: role.name,
			endpointId: endpoint.id,
		};
	} catch (error) {
		// The caller learns the project id only from a successful return, and the janitor only
		// purges projects that have a registration, so nothing else would ever delete this one.
		await deleteUninitializedProject(client, projectId, error);
		throw error;
	}
};

export const mintProjectKey = async (
	client: NeonClient,
	config: Config,
	projectId: string,
): Promise<MintedProjectKey> => {
	const response = await client.post(
		`/organizations/${pathSegment(config.neonOrgId)}/api_keys`,
		{
			key_name: `claimable-${projectId}`.slice(0, 64),
			project_id: projectId,
		},
	);
	const credential = parseUpstream(
		apiKeyResponse,
		response.data,
		"minting a project-scoped API key",
	);
	if (credential.project_id !== projectId) {
		await revokeProjectKey(client, config.neonOrgId, credential.id);
		throw new ServiceError(
			"upstream_error",
			"Neon returned an API key scoped to a different project; the key was revoked.",
			{ origin: "upstream" },
		);
	}
	return { id: credential.id, key: credential.key };
};

export const configureCapabilities = async (
	client: NeonClient,
	project: ProvisionedProject,
	capabilities: readonly Capability[],
	requestedDataApiBody?: DataApiCreateBody,
	realtimeBody?: RealtimeOptionsBody,
): Promise<ProvisionedServiceCredentials> => {
	const credentials: ProvisionedServiceCredentials = {};
	const projectPath = branchPath(project);
	const { createAuth, dataApiBody } = serviceProvisioning(
		capabilities.includes("auth"),
		capabilities.includes("data_api"),
		requestedDataApiBody,
	);

	if (createAuth) {
		const response = await client.post(`${projectPath}/auth`, {
			auth_provider: "better_auth",
			database_name: project.databaseName,
		});
		credentials.auth = parseAuthServiceCredential(response.data);
	}

	if (dataApiBody !== undefined) {
		const response = await client.post(
			`${projectPath}/data-api/${pathSegment(project.databaseName)}`,
			dataApiBody,
		);
		credentials.data_api = parseDataApiServiceCredential(response.data);
		if (dataApiCreateRequestsNeonAuth(dataApiBody)) {
			const existing = await client.get(`${projectPath}/auth`);
			credentials.auth = parseAuthServiceCredentialPublic(existing.data);
		}
	}

	if (capabilities.includes("realtime")) {
		await client.post(`${projectPath}/realtime`, realtimeBody ?? {});
		credentials.realtime = await readRealtimeCredential(client, project);
	}

	return credentials;
};

type BranchRef = Pick<ProvisionedProject, "projectId" | "branchId">;

const branchPath = (branch: BranchRef): string =>
	`/projects/${pathSegment(branch.projectId)}/branches/${pathSegment(branch.branchId)}`;

/** `@neon/realtime` connects over WebSocket; Neon reports the endpoint as https. */
export const realtimeWebSocketUrl = (invocationUrl: string): string => {
	const url = new URL(invocationUrl);
	if (url.protocol !== "https:") {
		throw new ServiceError(
			"upstream_error",
			`Neon returned a Realtime invocation URL with protocol ${url.protocol}; expected https:.`,
			{ origin: "upstream" },
		);
	}
	url.protocol = "wss:";
	return url.toString();
};

export const realtimeRotated = (
	state: RealtimeState,
	previousRevision: number,
): boolean =>
	!state.pending && state.revision !== undefined && state.revision > previousRevision;

const REALTIME_TIMEOUT_MS = 60_000;

const realtimeTimeout = (action: string): ServiceError =>
	new ServiceError("upstream_error", `Timed out waiting for Neon to ${action}.`, {
		origin: "upstream",
	});

const getRealtimeState = async (
	client: NeonClient,
	branch: BranchRef,
): Promise<RealtimeState> => {
	const response = await client.get(`${branchPath(branch)}/realtime`);
	return parseUpstream(realtimeStateResponse, response.data, "reading Realtime");
};

const waitForRealtime = async (
	client: NeonClient,
	branch: BranchRef,
	isDone: (state: RealtimeState) => boolean,
	action: string,
): Promise<RealtimeState> => {
	const deadline = Date.now() + REALTIME_TIMEOUT_MS;
	while (true) {
		const state = await getRealtimeState(client, branch);
		if (isDone(state)) return state;
		if (Date.now() >= deadline) throw realtimeTimeout(action);
		await setTimeout(OPERATION_POLL_INTERVAL_MS);
	}
};

/** Neon enables Realtime asynchronously: the POST returns 202 and GET reports `pending`. */
export const readRealtimeCredential = async (
	client: NeonClient,
	branch: BranchRef,
): Promise<RealtimeServiceCredential> => {
	const deadline = Date.now() + REALTIME_TIMEOUT_MS;
	while (true) {
		const state = await waitForRealtime(
			client,
			branch,
			(current) => !current.pending,
			"enable Realtime",
		);
		if (!state.enabled || state.invocation_url === undefined) {
			throw new ServiceError(
				"upstream_error",
				"Neon reported Realtime as not enabled after enabling it.",
				{ origin: "upstream", details: { enabled: state.enabled } },
			);
		}
		const response = await client.get(`${branchPath(branch)}/realtime/secret`);
		const secret = parseUpstream(
			realtimeSecretResponse,
			response.data,
			"reading the Realtime secret",
		);
		if (!secret.pending) {
			return {
				url: realtimeWebSocketUrl(state.invocation_url),
				secret: secret.secret,
				allowed_origins: state.allowed_origins ?? [],
			};
		}
		if (Date.now() >= deadline) throw realtimeTimeout("issue the Realtime secret");
		await setTimeout(OPERATION_POLL_INTERVAL_MS);
	}
};

/**
 * Replaces the Realtime secret so a holder of the pre-claim secret loses access. Realtime stays
 * enabled. A branch without Realtime (disabled, or in a region Neon does not serve it from) has
 * no secret to rotate.
 */
export const rotateRealtimeSecret = async (
	client: NeonClient,
	branch: BranchRef,
): Promise<void> => {
	let state: RealtimeState;
	try {
		state = await waitForRealtime(
			client,
			branch,
			(current) => !current.pending,
			"settle Realtime before the claim",
		);
	} catch (error) {
		if (
			error instanceof ServiceError &&
			error.code === "upstream_error" &&
			error.options.upstreamStatus === 404
		) {
			return;
		}
		throw error;
	}
	if (!state.enabled) return;
	const previousRevision = state.revision;
	if (previousRevision === undefined) {
		throw new ServiceError(
			"upstream_error",
			"Neon reported Realtime enabled without a revision, so the secret rotation cannot be confirmed.",
			{ origin: "upstream" },
		);
	}
	await retryRepeatableNeonCall(() =>
		client.post(`${branchPath(branch)}/realtime/rotate_secret`),
	);
	await waitForRealtime(
		client,
		branch,
		(current) => realtimeRotated(current, previousRevision),
		"rotate the Realtime secret",
	);
};

export const revokeProjectKey = async (
	client: NeonClient,
	orgId: string,
	keyId: number,
): Promise<void> => {
	await client.delete(
		`/organizations/${pathSegment(orgId)}/api_keys/${pathSegment(String(keyId))}`,
	);
};

export const deleteClaimableProject = async (
	client: NeonClient,
	projectId: string,
): Promise<void> => {
	await client.delete(`/projects/${pathSegment(projectId)}`);
};

export const createProjectTransferRequest = async (
	client: NeonClient,
	projectId: string,
	ttlSeconds: number,
): Promise<ProjectTransferRequest> => {
	const response = await client.post(
		`/projects/${pathSegment(projectId)}/transfer_requests`,
		{ ttl_seconds: ttlSeconds },
	);
	const transfer = parseUpstream(
		transferRequestResponse,
		response.data,
		"creating a project transfer request",
	);
	if (transfer.project_id !== projectId) {
		throw new ServiceError(
			"upstream_error",
			"Neon created a transfer request for a different project.",
			{ origin: "upstream" },
		);
	}
	return { id: transfer.id, expiresAt: new Date(transfer.expires_at) };
};

export const getProjectOwnerOrg = async (
	client: NeonClient,
	projectId: string,
): Promise<string | null> => {
	try {
		const response = await client.get(`/projects/${pathSegment(projectId)}`);
		const project = parseUpstream(
			projectOwnerResponse,
			response.data,
			"checking project ownership",
		);
		return project.project.org_id ?? null;
	} catch (error) {
		if (
			error instanceof ServiceError &&
			error.code === "upstream_error" &&
			error.options.upstreamStatus === 404
		) {
			return null;
		}
		throw error;
	}
};

/**
 * 423 is a project operation still running. A gateway 502 or 503 may or may not have reached
 * Neon, so only calls that are safe to send twice may be repeated on one.
 */
const REPEATABLE_CALL_RETRY_STATUSES: ReadonlySet<number> = new Set([423, 502, 503]);

export const isRepeatableNeonFailure = (error: unknown): boolean =>
	error instanceof ServiceError &&
	error.code === "upstream_error" &&
	error.options.upstreamStatus !== undefined &&
	REPEATABLE_CALL_RETRY_STATUSES.has(error.options.upstreamStatus);

const retryRepeatableNeonCall = async <Result>(
	operation: () => Promise<Result>,
): Promise<Result> => {
	const deadline = Date.now() + 60_000;
	while (true) {
		try {
			return await operation();
		} catch (error) {
			if (!isRepeatableNeonFailure(error) || Date.now() >= deadline) {
				throw error;
			}
			await setTimeout(1000);
		}
	}
};

/**
 * Deletes a project this service just created and never handed out. A repeat after a gateway
 * 502 or 503 may find the project already deleted, so a 404 counts as done.
 */
export const deleteProvisionedProject = async (
	client: NeonClient,
	projectId: string,
): Promise<void> => {
	try {
		await retryRepeatableNeonCall(() => deleteClaimableProject(client, projectId));
	} catch (error) {
		if (
			error instanceof ServiceError &&
			error.code === "upstream_error" &&
			error.options.upstreamStatus === 404
		) {
			return;
		}
		throw error;
	}
};

const deleteUninitializedProject = async (
	client: NeonClient,
	projectId: string,
	original: unknown,
): Promise<void> => {
	try {
		await deleteProvisionedProject(client, projectId);
	} catch (error) {
		const failure = `project ${projectId}: ${toServiceError(error).message}`;
		throw new ServiceError(
			"internal_error",
			`Provisioning failed and cleanup was incomplete (${failure}).`,
			{ cause: original, details: { cleanup_failures: [failure] } },
		);
	}
};

const resetProjectRolePassword = async (
	client: NeonClient,
	project: Pick<ProvisionedProject, "projectId" | "branchId" | "roleName">,
): Promise<ProjectPasswordRole> => {
	const response = await retryRepeatableNeonCall(() =>
		client.post(
			`/projects/${pathSegment(project.projectId)}/branches/${pathSegment(project.branchId)}/roles/${pathSegment(project.roleName)}/reset_password`,
		),
	);
	const reset = parseUpstream(
		roleOperationsResponse,
		response.data,
		"resetting the claimable database role password",
	);
	await waitForProjectOperations(client, project.projectId, reset.operations);
	return { name: reset.role.name, updatedAt: reset.role.updated_at };
};

export type ProjectPasswordRole = {
	name: string;
	updatedAt: string;
};

export const listProjectPasswordRoles = async (
	client: NeonClient,
	project: Pick<ProvisionedProject, "projectId" | "branchId">,
): Promise<ProjectPasswordRole[]> => {
	const response = await client.get(
		`/projects/${pathSegment(project.projectId)}/branches/${pathSegment(project.branchId)}/roles`,
	);
	return parseUpstream(rolesResponse, response.data, "listing claimable database roles")
		.roles.filter(
			(role) =>
				role.authentication_method !== "oauth" &&
				role.authentication_method !== "no_login",
		)
		.map((role) => ({ name: role.name, updatedAt: role.updated_at }));
};

export const resetProjectRolePasswords = async (
	client: NeonClient,
	project: Pick<ProvisionedProject, "projectId" | "branchId">,
): Promise<ProjectPasswordRole[]> => {
	const roles = await listProjectPasswordRoles(client, project);
	const resetRoles: ProjectPasswordRole[] = [];
	for (const role of roles) {
		resetRoles.push(
			await resetProjectRolePassword(client, {
				...project,
				roleName: role.name,
			}),
		);
	}
	return resetRoles;
};

export const setProjectEndpointsDisabled = async (
	client: NeonClient,
	project: Pick<ProvisionedProject, "projectId" | "branchId">,
	disabled: boolean,
): Promise<void> => {
	const listed = await client.get(
		`/projects/${pathSegment(project.projectId)}/endpoints`,
	);
	const endpoints = parseUpstream(
		endpointsResponse,
		listed.data,
		"listing claimable project computes",
	).endpoints.filter((endpoint) => endpoint.branch_id === project.branchId);
	if (endpoints.length === 0) {
		throw new ServiceError(
			"upstream_error",
			"Neon returned no compute endpoint for the claimable branch.",
			{ origin: "upstream" },
		);
	}
	for (const endpoint of endpoints) {
		const response = await retryRepeatableNeonCall(() =>
			client.patch(
				`/projects/${pathSegment(project.projectId)}/endpoints/${pathSegment(endpoint.id)}`,
				{ endpoint: { disabled } },
			),
		);
		const updated = parseUpstream(
			endpointOperationsResponse,
			response.data,
			disabled
				? "disabling claimable project connections"
				: "re-enabling the claimed project compute",
		);
		await waitForProjectOperations(client, project.projectId, updated.operations);
	}
};
