import * as fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Type } from "@/utils/types";
import { globSync } from "glob";

type T = "controller" | "entity" | "service" | "middleware" | "migrations";
type ModuleExports = Record<string, unknown>;

function extractExports(importedModule: ModuleExports): Type[] {
	return Object.values(importedModule).filter(
		(exp): exp is Type => typeof exp === "function",
	);
}

async function getFilesRecursively(directory: string): Promise<string[]> {
	const entries = await fs.promises.readdir(directory, {
		withFileTypes: true,
	});
	const files = entries.map((entry) => {
		const res = path.resolve(directory, entry.name);
		return entry.isDirectory()
			? getFilesRecursively(res)
			: Promise.resolve(res);
	});
	return Array.prototype.concat(...(await Promise.all(files)));
}

export const FilesMapper = {
	/**
	 * Asynchronously imports modules from the given path.
	 *
	 * @param {string} path - The path to the modules to import. Can contain glob patterns  ./src/*.{ts,js} .
	 * @return {Promise<Type[]>} A promise that resolves to an array of imported modules.
	 */
	async _importModules(path: string): Promise<Type[]> {
		const files = path.includes("*")
			? globSync(path)
			: await getFilesRecursively(path);
		const modules: Type[] = [];
		for (const file of files) {
			if (
				file.endsWith(".ts") ||
				(file.endsWith(".js") &&
					!file.endsWith(".d.ts") &&
					!file.endsWith(".test.ts") &&
					!file.endsWith(".spec.ts"))
			) {
				try {
					const moduleUrl = pathToFileURL(file).href;
					const importedModule: ModuleExports = await import(moduleUrl);
					modules.push(...extractExports(importedModule));
				} catch (error) {
					console.error(`Failed to import module: ${file}`, error);
				}
			}
		}
		return modules;
	},

	/**
	 * A funtion to import modules only from directories
	 *
	 * @param {string} pathName - path to the file
	 * @param {"default" | "special"} [type="default"] - description of parameter
	 * @return {Type[] | undefined} description of return value
	 */
	forRoot<K>(
		pathName: string,
		type: "default" | "special" = "default",
	): Type[] | undefined {
		const __workingDir = path.join(process.cwd(), pathName);
		const result = fs
			.readdirSync(__workingDir)
			.filter((file) => file.startsWith("index") === false)
			.filter(
				(file) =>
					path.extname(file) === ".js" ||
					(file !== ".ts" && !file.endsWith(".d.ts")),
			)
			.filter(
				(file) => file.indexOf(".spec") === -1 && file.indexOf(".test") === -1,
			);

		if (type === "default") {
			return result.map(
				(file) => require(`${__workingDir}/${file}`).default as Type,
			);
		}

		if (type === "special") {
			const modules: Type[] = [];
			for (const file of result) {
				const module: ModuleExports = require(`${__workingDir}/${file}`);
				for (const key in module) {
					// Check if the key is a function
					const value = module[key];
					if (typeof value === "function") {
						modules.push(value as Type);
					}
				}
			}
			return modules;
		}
	},
	/**
	 * A funtion to import modules like "controller" | "entity" | "service" | "middleware" | "migrations"
	 *
	 * @param {string} pathName - path to modules
	 * @return {Type[]} description of return value
	 */
	forFeature<K>(pathName: string): Type[] {
		const __workingDir = path.join(process.cwd(), pathName);
		return fs
			.readdirSync(__workingDir)
			.filter((file) => file.startsWith("index") === false)
			.filter(
				(file) =>
					path.extname(file) === ".js" ||
					(file !== ".ts" && !file.endsWith(".d.ts")),
			)
			.filter(
				(file) => file.indexOf(".spec") === -1 && file.indexOf(".test") === -1,
			)
			.map((file) => require(`${__workingDir}/${file}`).default as Type);
	},
};
