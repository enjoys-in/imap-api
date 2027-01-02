import { HttpException } from "@enjoys/exception";
import { type Options, rateLimit } from "express-rate-limit";
function ThrottleException(
	message: object = {
		path: "/",
		info: "Request Throttled",
		solution: "Try Again after time",
	},
): void {
	new HttpException({
		name: "TOO_MANY_REQUESTS",
		message: "Current Rate Limit is Exceeded",
		stack: message,
	});
}
// Interface for rate limit options
type RateLimitOptions = Omit<Partial<Options>, "handler">;
export function UseLimiter(
	limit?: number | "noLimit",
	timeout = 0,
): MethodDecorator {
	return (
		target: object,
		key: string | symbol,
		descriptor: PropertyDescriptor,
	) => {
		const windowMinutes = timeout === 0 ? 1 : timeout;
		const options = {
			windowMs: windowMinutes * 60 * 1000, // 15 minutes
			max: 5, // Limit each IP to 100 requests per `window` (here, per 15 minutes)
			// standardHeaders: 'draft-7', // draft-6: RateLimit-* headers; draft-7: combined RateLimit header
			// legacyHeaders: false, // X-RateLimit-* headers

			handler: ThrottleException,
		};
		descriptor.value = rateLimit(options);
		return descriptor;
	};
}
