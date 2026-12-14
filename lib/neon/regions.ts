import { ServiceError } from "../errors/errors.ts";

/** Regions that accept new projects. Azure regions are deprecated for project creation. */
export const REGIONS = [
	"aws-us-east-1",
	"aws-us-east-2",
	"aws-us-west-2",
	"aws-eu-central-1",
	"aws-eu-west-2",
	"aws-ap-southeast-1",
	"aws-ap-southeast-2",
	"aws-sa-east-1",
] as const;

export type RegionId = (typeof REGIONS)[number];

/** Neon answers 404 "Realtime is not available for this project" in the other regions. */
export const REALTIME_REGIONS: readonly RegionId[] = [
	"aws-us-east-2",
	"aws-us-east-1",
	"aws-eu-central-1",
	"aws-ap-southeast-1",
];

/** Refuses before a project exists, so a Realtime request never leaves a project behind. */
export const requireRealtimeRegion = (
	capabilities: readonly string[],
	regionId: RegionId,
): void => {
	if (!capabilities.includes("realtime") || REALTIME_REGIONS.includes(regionId)) return;
	throw new ServiceError(
		"invalid_request",
		`Realtime is not available in ${regionId}. Pick one of: ${REALTIME_REGIONS.join(", ")}.`,
	);
};
