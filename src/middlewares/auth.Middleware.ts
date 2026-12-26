import { RouteResolver } from "@/app/common/RouteResolver";
import { __CONFIG__ } from "@/app/config";
import { PUBLIC_ROUTE_KEY } from "@/utils/helpers/constants";
import { AppRoles, type IUser } from "@/utils/interfaces/user.interface";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { match } from "path-to-regexp";

export class JwtAuth {
	/**
	 * Verifies a login JWT and returns its user. Throws when the token is
	 * invalid or expired, or when it is not a USER token.
	 */
	static userFromToken(token: string): IUser {
		const decodedToken = jwt.verify(
			token,
			__CONFIG__.SECRETS.JWT_SECRET_TOKEN,
		) as IUser;
		if (decodedToken.role !== AppRoles.USER) {
			throw new Error("Access Denied");
		}
		return decodedToken;
	}

	/**
	 * Validates the user's authorization token.
	 *
	 * @param {Request} req - The request object.
	 * @param {Response} res - The response object.
	 * @param {NextFunction} next - The next function in the middleware chain.
	 * @return {void} This function does not return a value.
	 */
	static validateUser(req: Request, res: Response, next: NextFunction) {
		try {
			const routeHandler = RouteResolver.mappedRoutes.find((layer: any) => {
				const path = req.originalUrl.split("?")[0];
				const matcher = match(layer.path, { decode: decodeURIComponent });
				const result = matcher(path);
				// const regex = new RegExp(
				//     `^${layer.path
				//         .replace(/\/:([^/]+)\?/g, '(?:/[^/]*)?')
				//         .replace(/\/:([^/]+)/g, '/[^/]+')}$`
				// );
				// return regex.test(path);
				return !!result;
			})?.handler;
			const isPublicRoute =
				routeHandler && Reflect.getMetadata(PUBLIC_ROUTE_KEY, routeHandler);

			if (isPublicRoute) {
				return next();
			}

			const authHeader =
				// An explicit token (header or ?token, e.g. EventSource) names the account;
				// the shared cookie belongs to whichever mailbox signed in last.
				(req.headers.authorization as string) ||
				(req.query?.token as string) ||
				(req.query?.access_token as string) ||
				req.cookies?.access_token ||
				null;

			if (!authHeader) {
				res
					.status(401)
					.json({
						message: "Authorization header is missing",
						result: null,
						success: false,
					})
					.end();

				return;
			}
			const token = authHeader?.replace(/^(JWT|Bearer)\s+/i, "").trim();
			if (!token) {
				res
					.status(401)
					.json({
						message: "Authorization Token is missing",
						result: null,
						success: false,
					})
					.end();
				return;
			}
			const decodedToken = jwt.verify(
				token,
				__CONFIG__.SECRETS.JWT_SECRET_TOKEN,
			) as IUser;
			if (decodedToken.role !== AppRoles.USER) {
				res
					.status(403)
					.json({ message: "Access Denied", result: null, success: false })
					.end();
				return;
			}
			// req.session["user"] = decodedToken
			req.user = decodedToken;
			// fetch client secerert from db or redis connection, for eg we use uid as secret
			req.clientSecret = decodedToken.uid || __CONFIG__.SECRETS.APP_SECRET;
			next();
		} catch (error: any) {
			res
				.status(401)
				.json({
					message: "Invalid Token",
					result: error.message,
					success: false,
				})
				.end();
			return;
		}
	}
	/**
	 * Validates if the user making the request is an admin.
	 *
	 * @param {Request} req - The request object.
	 * @param {Response} res - The response object.
	 * @param {NextFunction} next - The next function.
	 */

	static Me(req: Request, res: Response, next: NextFunction) {
		try {
			const authHeader =
				// An explicit token (header or ?token, e.g. EventSource) names the account;
				// the shared cookie belongs to whichever mailbox signed in last.
				(req.headers.authorization as string) ||
				(req.query?.token as string) ||
				(req.query?.access_token as string) ||
				req.cookies?.access_token ||
				null;

			if (!authHeader) {
				res
					.status(401)
					.json({
						message: "Authorization header is missing",
						result: null,
						success: false,
					})
					.end();
				return;
			}
			const token = authHeader?.replace("JWT ", "").replace("Bearer ", "");
			if (!token) {
				res
					.status(401)
					.json({
						message: "Authorization Token is missing",
						result: null,
						success: false,
					})
					.end();
				return;
			}
			const decodedToken = jwt.verify(
				token,
				__CONFIG__.SECRETS.JWT_SECRET_TOKEN,
			);
			res
				.json({
					message: "Validated Token",
					result: decodedToken,
					success: true,
				})
				.end();
			return;
		} catch (error: any) {
			res
				.status(401)
				.json({
					message: "Invalid Token",
					result: error.message,
					success: false,
				})
				.end();
			return;
		}
	}
}
