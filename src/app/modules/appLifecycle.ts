import { LIFECYCLE_HOOKS_KEY } from "@/utils/helpers/constants";
import type { Methods } from "@/utils/interfaces/application.interface";
import { AppEvents } from "@/utils/services/Events";

type LifecycleHook = () => void;
interface LifecycleModule {
	onModuleInit?: LifecycleHook;
	onModuleDestroy?: LifecycleHook;
	onAppError?: LifecycleHook;
}
/** A class registered with the lifecycle-hooks decorator. */
type LifecycleModuleClass = {
	new (): LifecycleModule;
	prototype: Partial<Record<Methods, LifecycleHook>>;
};

function registeredModules(): LifecycleModuleClass[] {
	return Reflect.getMetadata(LIFECYCLE_HOOKS_KEY, Reflect) || [];
}

export class AppLifecycleManager {
	private modules: LifecycleModuleClass[] = [];
	static isAppLifecycleManager = false;
	static setAppLifecycleManager() {
		AppLifecycleManager.isAppLifecycleManager = true;
		return true;
	}
	static initializeModules() {
		const modules = registeredModules();
		AppLifecycleManager.prototype.modules = modules;
		for (const Module of modules) {
			const instance = new Module();
			if (instance.onModuleInit) instance.onModuleInit();
		}
		AppLifecycleManager.ListenMethods();
	}

	static destroyModules() {
		for (const Module of registeredModules()) {
			const instance = new Module();
			if (instance.onModuleDestroy) instance.onModuleDestroy();
		}
	}

	// Handle App Error and emit `onAppError`
	static handleAppError(error: Error) {
		for (const Module of registeredModules()) {
			const instance = new Module();
			if (instance.onAppError) {
				AppEvents.emit("error", instance, error);
			}
		}
	}

	static ListenMethods() {
		AppLifecycleManager.prototype.onAppReady();
		AppLifecycleManager.prototype.onAppShutDown();
		AppLifecycleManager.prototype.onAppStart();
		AppLifecycleManager.prototype.onAppError();
	}
	// Helper function to check and execute module methods
	private checkAndExecute(methodName: Methods): void {
		for (const Module of this.modules) {
			if (Module.prototype[methodName]) {
				Module.prototype[methodName]?.();
			}
		}
	}

	onAppReady(): void {
		AppEvents.on("ready", () => {
			this.checkAndExecute("onAppReady"); // Check and execute onReady
		});
	}

	onAppShutDown(): void {
		AppEvents.on("shutdown", () => {
			this.checkAndExecute("onAppShutDown"); // Check and execute onShutDown
		});
	}

	onAppStart(): void {
		AppEvents.on("start", () => {
			this.checkAndExecute("onAppStart"); // Check and execute onStart
		});
	}

	onAppError(): void {
		AppEvents.on("error", () => {
			this.checkAndExecute("onAppError"); // Check and execute onError
		});
	}
}
