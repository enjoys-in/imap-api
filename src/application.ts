import * as http from "node:http";
import { join } from "node:path";
import { useHttpsRedirection } from "@/app/common/HttpsRedirection";
import { Interceptor } from "@/app/common/Interceptors";
import { RouteResolver } from "@/app/common/RouteResolver";
import { Logging } from "@/logs";
import mailOAuthRouter from "@/mail-oauth/router";
import oauthRouter from "@/mcp/oauth/router";
import mcpRouter from "@/mcp/router";
import { AppMiddlewares } from "@/middlewares/app.middleware";
import AppRoutes from "@/routes/web";
import { getSocketIo } from "@/utils/services/sockets/Sockets";
import BroadCastEvents from "@/utils/services/sockets/broadCastEvents";
import { AppLifecycleManager } from "@app/modules/appLifecycle";
import { createHandlers } from "@enjoys/exception";
import { CloseConnection, CreateConnection } from "@factory/typeorm";
import bodyParser from "body-parser";
import { blue } from "colorette";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type Application } from "express";
import fileUpload from "express-fileupload";
import helmet from "helmet";
import morgan from "morgan";
import { Modifiers } from "./app/common/Modifiers";
import { __CONFIG__ } from "./app/config";
import { AppEvents } from "./utils/services/Events";
import { Cache } from "./utils/services/redis/cacheService";
// Reconnects mailboxes that were in use before a restart (registers on AppEvents "start").
import "./handlers/services/ActiveAccountRestorer";

const io = getSocketIo();

/** Request URL for the access log, with ?token= / ?access_token= values hidden. */
morgan.token("safe-url", (req: http.IncomingMessage) =>
	(req.url ?? "").replace(
		/([?&](?:access_token|token)=)[^&#]*/gi,
		"$1[redacted]",
	),
);

/**
 * OAuth and discovery routes are called cross-origin by AI clients; their
 * router sets its own open CORS (including OPTIONS preflights), so the app's
 * credentialed allow-list must not answer for them first.
 */
const OWN_CORS_PATHS =
	/^\/(oauth\/(token|register)|\.well-known\/oauth-(protected-resource|authorization-server))(\/|$)/;

class AppServer {
	static App: Application = express();
	static PORT = +__CONFIG__.APP.APP_PORT;
	/**
	 * Initializes the constructor.
	 */
	constructor() {
		AppLifecycleManager.initializeModules();
		this.ApplyConfiguration();
		this.InitMiddlewares();
		this.LoadInterceptors();
		this.RegisterRoutes();
		this.ExceptionHandler();
		this.GracefulShutdown();
	}
	/**
	 * Applies the necessary configurations to the AppServer.
	 *
	 * No parameters.
	 *
	 * @return {void} This function does not return anything.
	 */
	private ApplyConfiguration(): void {
		Logging.dev("Applying Express Server Configurations");
		this.MakeAssetsPublic();
		Modifiers.useRoot(AppServer.App);
		AppServer.App.use(helmet({ crossOriginResourcePolicy: false }));
		AppServer.App.use(
			morgan(
				":method :safe-url :status :response-time ms - :res[content-length]",
			),
		);
		const appCors = cors({
			origin: [
				"http://localhost:9502",
				"http://localhost:9550",
				"http://localhost:3000",
				"http://127.0.0.1:3000",
				// extra origins, comma separated: CORS_ORIGINS=https://a.com,https://b.com
				...(process.env.CORS_ORIGINS ?? "")
					.split(",")
					.map((o) => o.trim().replace(/\/$/, ""))
					.filter(Boolean),
			],
			optionsSuccessStatus: 200,
			methods: ["GET", "POST", "PUT", "DELETE", "PATCH"],

			credentials: true,
		});
		AppServer.App.use((req, res, next) =>
			OWN_CORS_PATHS.test(req.path) ? next() : appCors(req, res, next),
		);
		AppServer.App.use(bodyParser.json({ limit: "30mb" }));
		AppServer.App.use(useHttpsRedirection);
		// express-session is intentionally not registered: nothing reads
		// req.session, and its MemoryStore grew without bound. See Session.ts.
		AppServer.App.use(fileUpload({ tempFileDir: "./" }));
		AppServer.App.use(bodyParser.urlencoded({ extended: false }));
		AppServer.App.use(AppMiddlewares.attachIoToRequestHandler(io));
		AppServer.App.use(cookieParser(__CONFIG__.SECRETS.COOKIE_SECRET));
	}
	/**
	 * Configures the Express application to serve static assets.
	 *
	 * Sets up a route to serve static files from the 'uploads' directory under the '/public' path.
	 * The function configures various options for serving static files, such as ignoring dotfiles,
	 * disabling etag, setting file extensions, and setting cache max age to 1 day. Additionally,
	 * a custom header with a timestamp is added to each response.
	 */
	private MakeAssetsPublic() {
		const options = {
			dotfiles: "ignore",
			etag: false,
			extensions: ["htm", "html"],
			index: false,
			maxAge: "1d",
			redirect: false,
			setHeaders(res: express.Response) {
				res.set("x-timestamp", String(Date.now()));
			},
		};
		AppServer.App.use(
			"/public",
			express.static(join(process.cwd(), "uploads"), options),
		);
	}
	/**
	 * Initializes the middlewares for the application.
	 *
	 * This function checks the environment variable `APP_ENV` and if it is set
	 * to `'production'`, it adds the necessary middlewares for request headers
	 * and API protection to the application server.
	 */
	private InitMiddlewares(): void {
		Logging.dev("Middlewares Initiated");
		// Google/Microsoft mailbox sign-in. Mounted ahead of the production
		// header and api_key checks: these are plain browser navigations (and
		// the provider's redirect back), which cannot carry those headers.
		AppServer.App.use(mailOAuthRouter);
		/** Enable Request headers for production */
		if (
			__CONFIG__.APP.APP_ENV.toUpperCase() === "PRODUCTION" ||
			__CONFIG__.APP.APP_ENV.toUpperCase() === "PROD"
		) {
			AppServer.App.use(AppMiddlewares.IRequestHeaders());
			AppServer.App.use(AppMiddlewares.isApiProtected());
		}
		/** Enable Signature header validation on api routes */
		// AppServer.App.use(AppMiddlewares.SecureApiRoutesWithValidateSignature)

		/** Add your custom middlewares here , if needed on app server initiated */
	}
	/**
	 * Load the interceptors for the app server.
	 *
	 * @param {type} paramName - description of parameter
	 * @return {type} description of return value
	 */
	private LoadInterceptors(): void {
		Interceptor.useInterceptors(AppServer.App, {
			response: { "X-API-PLATFORM STATUS": "OK" }, // enter your custom interceptor in object format
			isEnable: true, // default is false
		});
	}
	/**
	 * Registers the routes for the application.
	 *
	 * @param {type} paramName - description of parameter
	 * @return {type} description of return value
	 */
	private RegisterRoutes(): void {
		Logging.dev("Registering Routes");
		// Registered ahead of AppRoutes, whose final "*" route rejects unknown paths.
		AppServer.App.use(oauthRouter);
		AppServer.App.use("/mcp", mcpRouter);
		AppServer.App.use(AppRoutes);
		RouteResolver.Mapper(AppServer.App, { listEndpoints: true });
	}
	/**
	 * ExceptionHandler function.
	 *
	 * @param {Error} err - The error that occurred.
	 * @param {Request} req - The request object.
	 * @param {Response} res - The response object.
	 * @param {NextFunction} next - The next function to call.
	 * @return {void} There is no return value.
	 */

	private ExceptionHandler(): void {
		Logging.dev("Exception Handler Initiated");
		const { ExceptionHandler } = createHandlers();
		AppServer.App.use(ExceptionHandler);
	}
	private InitServer() {
		const server = http
			.createServer(AppServer.App)
			.listen(AppServer.PORT, () => {
				io.attach(server);
				AppEvents.emit("ready");
				console.log(
					blue(`Application Started Successfully on ${__CONFIG__.APP.APP_URL}`),
				);
			});
		server.on("close", () => {
			AppEvents.emit("shutdown");
			this.CloseServer(server);
		});
		server.on("listening", () => {
			console.log("The server is now ready and listening for connections.");
			AppEvents.emit("start");
		});
		server.on("error", (err: NodeJS.ErrnoException) => {
			AppEvents.emit("error");
			if (err.code === "EADDRINUSE") {
				Logging.dev(
					`Address in use, retrying on port ${AppServer.PORT}`,
					"error",
				);
			} else {
				console.log(`server.listen ERROR: ${err.code}`);
			}
		});
	}
	/**
	 * Initializes the application.
	 */
	InitializeApplication(): Application {
		Logging.dev("Application Dependencies Injected");
		try {
			CreateConnection()
				.then(() => this.InitServer())
				.catch((error) => {
					Logging.dev(error);
					process.exit(1);
				});
			return AppServer.App;
		} catch (error) {
			Logging.dev((error as Error).message, "error");
			return AppServer.App;
		}
	}
	/**
	 * Gracefully shuts down the application.
	 *
	 * @private
	 */
	private GracefulShutdown(): void {
		process.on("SIGINT", () => {
			this.closeAllOpenedConnection();
			Logging.dev("Manually Shutting Down", "notice");
			process.exit(1);
		});
		process.on("SIGTERM", () => {
			this.closeAllOpenedConnection();
			Logging.dev("Received SIGTERM, shutting down gracefully", "notice");
			process.exit(0);
		});
		process.on("uncaughtException", (err, origin) => {
			AppLifecycleManager.handleAppError(err);
			Logging.dev(
				`Uncaught Exception ${err.name} ${err.message}${err.stack}`,
				"error",
			);
			Logging.dev(`Origin Of Error ${origin} `, "error");
		});
		process.on("unhandledRejection", (reason, promise) => {
			AppLifecycleManager.handleAppError(reason as Error);
			Logging.dev(
				`Unhandled Rejection at ${promise}, reason: ${reason}`,
				"error",
			);
		});
	}
	private closeAllOpenedConnection() {
		AppLifecycleManager.destroyModules();
		BroadCastEvents.sendServerClosed();
		AppEvents.emit("shutdown");
		/** NOTE  Close Database/Redis or any opened Connection */
		CloseConnection();
		Cache.closeConnection();
	}
	/**
	 * Closes the given server and exits the process.
	 *
	 * @param {http.Server} server - The server to be closed.
	 */
	private CloseServer(server: http.Server): void {
		server.close(() => process.exit(1));
	}
}
export const bootstrap = { AppServer: new AppServer(), express };
