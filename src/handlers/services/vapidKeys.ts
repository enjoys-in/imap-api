import { __CONFIG__ } from "@/app/config";

export interface VapidConfig {
	publicKey: string;
	privateKey: string;
	subject: string;
}

/**
 * The web push keypair, from VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT (generate with
 * `npx web-push generate-vapid-keys`; the subject is a mailto: or https: URL). Empty values turn web push off.
 */
export const VAPID: VapidConfig = {
	publicKey: __CONFIG__.VAPID.PUBLIC_KEY,
	privateKey: __CONFIG__.VAPID.PRIVATE_KEY,
	subject: __CONFIG__.VAPID.SUBJECT,
};
