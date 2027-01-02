import { join } from "node:path";
import express from "express";
import type { Application, NextFunction, Request, Response } from "express";
import { pathToRegexp } from "path-to-regexp";
import type * as serveStatic from "serve-static";
type Options = {
	rootPath?: string;
	exclude?: string[];
	urlPath?: string;
	staticOptions?: serveStatic.ServeStaticOptions;
};

function isRouteExcluded(req: Request, paths: string[]) {
	return paths.some((path) => {
		const re = pathToRegexp(path);
		const queryParamsIndex = req.originalUrl.indexOf("?");
		const pathName =
			queryParamsIndex >= 0
				? req.url.slice(0, queryParamsIndex)
				: req.originalUrl;

		if (!re.regexp.exec(pathName)) {
			return false;
		}
		return true;
	});
}

export const ServeStaticModule = {
	/**
	 * Exposes the specified directory as a static asset directory.
	 *  Specially use for  React Application to handle routing.
	 * @param {Application} app - The Express application instance.
	 * @param {Options} options - The options for serving static files.
	 */
	expose(app: Application, options: Options = {}) {
		const rootPath = options?.rootPath || join(process.cwd(), "public");
		const indexFile = join(rootPath, "index.html");
		const exclude = options.exclude || [];
		options.urlPath = options?.urlPath || "*";
		options.exclude = exclude;
		const renderFile = (req: Request, res: Response, next: NextFunction) => {
			if (!isRouteExcluded(req, exclude)) res.sendFile(indexFile);
			else next();
		};
		app.use(express.static(rootPath));
		app.get(options.urlPath, renderFile);
	},
};
