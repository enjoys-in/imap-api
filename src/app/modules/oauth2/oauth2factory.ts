import type {
	AuthProvidersList,
	IAuthProvider,
} from "@/utils/interfaces/provider.interface";
import { GithubAuthProvider } from "./provider/GithubAuthProvider";
import { GoogleAuthProvider } from "./provider/GoogleAuthProvider";

const authProviders: Record<string, IAuthProvider> = {};
const sessions: Record<string, string> = {};

function validateInputs(
	clientId: string,
	clientSecret: string,
	redirectUri: string,
): void {
	if (!clientId || clientId.trim() === "") {
		throw new Error("Client ID cannot be empty.");
	}

	if (!clientSecret || clientSecret.trim() === "") {
		throw new Error("Client Secret cannot be empty.");
	}

	if (!redirectUri || redirectUri.trim() === "") {
		throw new Error("Redirect URI cannot be empty.");
	}

	const redirectUrlRegex = /^(https?):\/\/[^\s$.?#].[^\s]*$/;
	if (!redirectUrlRegex.test(redirectUri)) {
		throw new Error("Redirect URI is not a valid URL.");
	}
}

export const AuthProviderFactory = {
	createProvider(
		providerName: AuthProvidersList,
		clientId: string,
		clientSecret: string,
		redirectUri: string,
	): IAuthProvider {
		validateInputs(clientId, clientSecret, redirectUri);
		switch (providerName.toLowerCase()) {
			case "google":
				return new GoogleAuthProvider(clientId, clientSecret, redirectUri);
			case "github":
				return new GithubAuthProvider(clientId, clientSecret, redirectUri);
			default:
				throw new Error(`Provider ${providerName} not supported.`);
		}
	},
	providerStore() {
		return authProviders;
	},
	authSessions() {
		return sessions;
	},
};
