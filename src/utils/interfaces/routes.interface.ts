import type { Request, Response } from "express";
export type RoutingMethods =
	| "GET"
	| "POST"
	| "PUT"
	| "DELETE"
	| "PATCH"
	| "OPTIONS"
	| "HEAD"
	| "ALL";
export interface RoutesTypes {
	routeName: string;
	method: RoutingMethods;
	path: string;
	handler: (req: Request, res: Response) => unknown;
	middleware?: [];
}
export interface RoutesTypes {
	parseRequest?: true;
	parseHandler?: (req: Request, res: Response) => unknown;
}
export interface RoutesTypes {
	onRequest?: (req: Request, res: Response) => unknown;
	beforeRequest?: (req: Request, res: Response) => unknown;
	afterResponse?: (req: Request, res: Response) => unknown;
}
