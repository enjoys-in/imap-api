function positiveInt(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Limits are per signed-in user, not per IP. Counters are kept per process. */
export const MCP_CONFIG = {
	/** Every MCP request a user makes, whatever the tool. */
	requestsPerMinute: positiveInt("MCP_RATE_LIMIT_PER_MINUTE", 120),
	/** Emails a user may send through the send_email tool. */
	sendsPerHour: positiveInt("MCP_SEND_LIMIT_PER_HOUR", 20),
} as const;
