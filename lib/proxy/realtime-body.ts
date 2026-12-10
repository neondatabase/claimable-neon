import { z } from "zod";

/** Neon's `RealtimeOptions` constraints, so a refused origin fails here with the field named. */
const allowedOrigin = z
	.string()
	.min(1)
	.max(2048)
	.regex(
		/^(\*|https?:\/\/[^/?#@,*\s]+)$/,
		'Expected "*" or an http(s) origin with no path, query, or fragment.',
	);

export const realtimeOptionsBody = z
	.object({
		allowed_origins: z.array(allowedOrigin).max(16).optional(),
	})
	.strict();

export type RealtimeOptionsBody = z.infer<typeof realtimeOptionsBody>;
