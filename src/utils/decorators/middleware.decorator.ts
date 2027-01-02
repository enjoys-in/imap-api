import type { NextFunction, Request, Response } from "express";

/** A middleware class with an `activate(req, res, next)` method, as taken by `UseMiddleware`. */
interface MiddlewareClass {
	activate(req: Request, res: Response, next: () => void): unknown;
}

type RouteArgs = [Request, Response, NextFunction];

/** Signature shared by the decorators here that work on both a class and a single method. */
type ClassOrMethodDecorator = (
	target: object,
	propertyKey?: string | symbol,
	descriptor?: PropertyDescriptor,
) => PropertyDescriptor | undefined;

/** The prototype of a decorated class, whose methods get wrapped. */
function prototypeOf(target: object): Record<string, unknown> {
	return (target as { prototype: Record<string, unknown> }).prototype;
}

/**
 * A decorator that applies middleware to a controller or individual controller methods.
 *
 * This decorator takes an instance of a middleware class as an argument. The middleware class
 * should have a method called `activate` that takes 3 arguments: `req`, `res`, and `next`.
 *
 * If the decorator is used on a controller class, all methods of the controller will have the
 * middleware applied. If the decorator is used on a method, only that method will have the
 * middleware applied.
 *
 */
export function UseMiddleware<T>(
	middlewareInstance: new () => MiddlewareClass,
): ClassDecorator & MethodDecorator {
	const decorator: ClassOrMethodDecorator = (
		target,
		propertyKey,
		descriptor,
	) => {
		if (propertyKey && descriptor) {
			// Method decorator
			const originalMethod = descriptor.value;
			const instance = new middlewareInstance();

			descriptor.value = function (...args: unknown[]) {
				const [req, res] = args as RouteArgs;
				instance.activate(req, res, () => {
					originalMethod.apply(this, args); // Preserve `this` context
				});
			};

			return descriptor;
		}
		if (!propertyKey && !descriptor) {
			// Class decorator
			const prototype = prototypeOf(target);
			const methodNames = Object.getOwnPropertyNames(prototype).filter(
				(methodName) => methodName !== "constructor",
			);

			for (const methodName of methodNames) {
				const originalMethod = prototype[methodName];
				if (typeof originalMethod === "function") {
					const instance = new middlewareInstance();

					prototype[methodName] = function (this: unknown, ...args: unknown[]) {
						const [req, res] = args as RouteArgs;
						instance.activate(req, res, () => {
							originalMethod.apply(this, args); // Preserve `this` context
						});
					};
				}
			}
		}
	};
	return decorator as ClassDecorator & MethodDecorator;
}

export function Middleware(
	middleware: (req: Request, res: Response, next: NextFunction) => void,
): ClassDecorator & MethodDecorator {
	const decorator: ClassOrMethodDecorator = (
		target,
		propertyKey,
		descriptor,
	) => {
		// Class decorator (only 1 argument is passed)
		if (
			typeof propertyKey === "undefined" &&
			typeof descriptor === "undefined"
		) {
			const prototype = prototypeOf(target);

			// Get all the method names in the class (excluding the constructor)
			const methodNames = Object.getOwnPropertyNames(prototype).filter(
				(methodName) => methodName !== "constructor",
			);

			// Apply middleware to all methods in the class
			for (const methodName of methodNames) {
				const originalMethod = prototype[methodName];

				if (typeof originalMethod === "function") {
					prototype[methodName] = function (this: unknown, ...args: unknown[]) {
						const [req, res] = args as RouteArgs;
						middleware(req, res, () => {
							originalMethod.apply(this, args); // Preserve `this` context
						});
					};
				}
			}
		}
		// Method decorator (3 arguments are passed)
		else if (propertyKey && descriptor) {
			const originalMethod = descriptor.value;

			descriptor.value = function (...args: unknown[]) {
				const [req, res] = args as RouteArgs;
				middleware(req, res, () => {
					originalMethod.apply(this, args); // Preserve `this` context
				});
			};

			return descriptor;
		}
	};
	return decorator as ClassDecorator & MethodDecorator;
}
