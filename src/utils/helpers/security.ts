import * as crypto from "node:crypto";
import { __CONFIG__ } from "@/app/config";
import CryptoJS from "crypto-js";
import type { RoutingMethods } from "../interfaces/routes.interface";
const ALGORITHM = "aes-256-cbc";
const ENCODING = "hex";
// From the environment only; config fails at startup when it is missing.
const ENCRYPTION_KEY: string = __CONFIG__.SECRETS.ENCRYPTION_KEY;
const IV_LENGTH = 16;

/**
 * @class Security
 * Used for encrypting and decrypting data.
 * Use CryptoJS for more advanced encryption and decryption. Visit https://www.npmjs.com/package/crypto-js
 */
export class Security {
	/**
     * @typedef {Object} KeyPair
     * @property {string} publicKey - The generated public key in PEM format.
     * @property {string} privateKey - The generated private key in PEM format.
     * @example 
            var crypt = new JSEncrypt();
            //You can also use setPrivateKey and setPublicKey, they are both alias to setKey
            crypt.setKey(__YOUR_OPENSSL_PRIVATE_OR_PUBLIC_KEY__); 

            var text = 'test';
            var enc = crypt.encrypt(text);
     * @return {{generateKeyPair: (passphrase: string) => KeyPair, encrypt: (text: string, publicKey: string) => string, decrypt: (encryptedText: string, privateKey: string, passphrase: string) => string}}
     */
	asymmetric() {
		/**
		 * Generates an RSA key pair with the given passphrase.
		 *
		 * @param {string} passphrase - The passphrase used to encrypt the private key.
		 * @return {KeyPair} An object containing the generated public and private keys in PEM format.
		 */
		function generateKeyPair(passphrase: string): {
			publicKey: string;
			privateKey: string;
		} {
			const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
				modulusLength: 4096,
				publicKeyEncoding: {
					type: "spki",
					format: "pem",
				},
				privateKeyEncoding: {
					type: "pkcs8",
					format: "pem",
					cipher: "aes-256-cbc",
					passphrase: passphrase,
				},
			});

			return {
				publicKey,
				privateKey,
			};
		}
		/**
		 * Encrypts the given text using the provided public key.
		 *
		 * @param {string} text - The text to encrypt.
		 * @param {string} publicKey - The public key in PEM format to encrypt with.
		 * @return {string} The encrypted text as a base64 encoded string.
		 */
		const encrypt = (text: string, publicKey: string) => {
			return crypto
				.publicEncrypt(publicKey, Buffer.from(text, "utf8"))
				.toString("base64");
		};

		/**
		 * Decrypts the given encrypted text using the provided private key and passphrase.
		 *
		 * @param {string} encryptedText - The encrypted text to decrypt.
		 * @param {string} privateKey - The private key in PEM format to decrypt with.
		 * @param {string} passphrase - The passphrase used to encrypt the private key.
		 * @return {string} The decrypted text as a UTF-8 encoded string.
		 */
		const decrypt = (
			encryptedText: string,
			privateKey: string,
			passphrase: string,
		) => {
			return crypto
				.privateDecrypt(
					{
						key: privateKey.toString(),
						passphrase,
					},
					Buffer.from(encryptedText, "base64"),
				)
				.toString("utf8");
		};

		/**
		 * Encrypts the given text using RSA public key and OAEP padding.
		 *
		 * @param {string} plainText - The text to encrypt.
		 * @param {string} public_key - The RSA public key in PEM format for encryption.
		 * @return {string} The encrypted text as a base64 encoded string.
		 */
		function encryptV1(plainText: string, public_key: string) {
			return crypto.publicEncrypt(
				{
					key: public_key,
					padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
					oaepHash: "sha256",
				},
				Buffer.from(plainText),
			);
		}

		/**
		 * Decrypts the given encrypted text using RSA private key and OAEP padding.
		 *
		 * @param {string} encryptedText - The base64-encoded encrypted text to decrypt.
		 * @param {string} private_key - The RSA private key in PEM format for decryption.
		 * @return {Buffer} The decrypted data.
		 */
		function decryptV2(encryptedText: string, private_key: string) {
			return crypto.privateDecrypt(
				{
					key: private_key,
					padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
					oaepHash: "sha256",
				},
				Buffer.from(encryptedText, "base64"),
			);
		}

		return {
			generateKeyPair,
			encrypt,
			encryptV1,
			decrypt,
			decryptV2,
		};
	}

	/**
	 * Asynchronously generates an encryption object with `Encrypt` and `Decrypt` methods.
	 *
	 * @return {Promise<{Encrypt: (data: string | object) => string, Decrypt: (text: string) => string}>} An object with `Encrypt` and `Decrypt` methods.
	 * The `Encrypt` method encrypts the given data and returns a string in the format of `${iv}:${encrypted}`.
	 * The `Decrypt` method decrypts the given text and returns the decrypted data.
	 */
	async DataToEncyptedStringWithIV() {
		return {
			Encrypt(data: string | object): string {
				const plain = typeof data === "object" ? JSON.stringify(data) : data;
				const iv = crypto.randomBytes(IV_LENGTH);
				const cipher = crypto.createCipheriv(
					ALGORITHM,
					Buffer.from(ENCRYPTION_KEY),
					iv,
				);
				let encrypted = cipher.update(plain);
				encrypted = Buffer.concat([encrypted, cipher.final()]);
				return `${iv.toString(ENCODING)}:${encrypted.toString(ENCODING)}`;
			},
			Decrypt(text: string): string {
				const textParts = text.split(":");
				// split() always yields at least one element, so shift() is defined.
				const iv = Buffer.from(textParts.shift() ?? "", ENCODING);
				const encryptedText = Buffer.from(textParts.join(":"), ENCODING);
				const decipher = crypto.createDecipheriv(
					ALGORITHM,
					Buffer.from(ENCRYPTION_KEY),
					iv,
				);
				let decrypted = decipher.update(encryptedText);
				decrypted = Buffer.concat([decrypted, decipher.final()]);

				return decrypted.toString();
			},
		};
	}

	/**
	 * Encrypts or decrypts the given data using the AES encryption algorithm.
	 *
	 * @param {string | object} data - The data to be encrypted or decrypted.
	 * @param {string} [secret] - The secret key used for encryption and decryption. If not provided, the default encryption key will be used.
	 * @return {{EncryptToString: () => string, DecryptFromString: () => string}} An object with two methods:
	 * - `EncryptToString`: Encrypts the data and returns it as a string.
	 * - `DecryptFromString`: Decrypts the data from a string and returns it as a string.
	 */
	EncryptDecryptData(data: string | object, secret?: string) {
		// Shared by both methods: EncryptToString stringifies it in place.
		let value = data;
		return {
			EncryptToString: () => {
				if (typeof value === "object") {
					value = JSON.stringify(value);
				}
				return CryptoJS.AES.encrypt(value, secret || ENCRYPTION_KEY).toString();
			},
			DecryptFromString: () => {
				// Ciphertext is always a string; objects are only passed to encrypt.
				return CryptoJS.AES.decrypt(
					value as string,
					secret || ENCRYPTION_KEY,
				).toString(CryptoJS.enc.Utf8);
			},
		};
	}

	/**
	 * Generates a signature for the given method, URI, body, and client secret.
	 *
	 * @param {RoutingMethods} method - The HTTP method used for the request.
	 * @param {string} uri - The URI of the request.
	 * @param {unknown} body - The body of the request.
	 * @param {string} clientSecret - The client secret used for generating the signature.
	 * @return {Promise<string>} A promise that resolves to the generated signature.
	 */
	async GenerateSignature(
		method: RoutingMethods,
		uri: string,
		body?: unknown,
		clientSecret?: string,
	): Promise<string> {
		let decodedString: string;
		if (method === "GET") {
			decodedString = this.PurifiedString(method, uri);
		} else {
			decodedString = this.PurifiedString(method, uri, body);
		}

		const secret = clientSecret || __CONFIG__.SECRETS.APP_SECRET;
		const hmac = crypto.createHmac("sha512", secret).update(decodedString);
		return hmac.digest("hex");
	}
	/**
	 * Verifies the signature of a request using the provided method, URI, body, and client secret.
	 *
	 * @param {string} method - The HTTP method of the request.
	 * @param {string} uri - The URI of the request.
	 * @param {unknown} body - The body of the request.
	 * @param {string} clientSecret - The client secret used to generate the signature.
	 * @param {string} providedSignature - The hex signature the client sent.
	 * @return {Promise<boolean>} Whether the provided signature matches.
	 */
	async VerifySignature(
		method: RoutingMethods,
		uri: string,
		body: unknown,
		clientSecret: string,
		providedSignature: string,
	): Promise<boolean> {
		const expectedSignature = await this.GenerateSignature(
			method,
			uri,
			body,
			clientSecret,
		);
		const expectedBuf = Buffer.from(expectedSignature, "hex");
		const providedBuf = Buffer.from(String(providedSignature ?? ""), "hex");
		if (expectedBuf.length !== providedBuf.length) return false;
		return crypto.timingSafeEqual(expectedBuf, providedBuf);
	}
	/**
	 * Sorts the query parameters in the given URL and returns the sorted URL.
	 *
	 * @param {string} wholeUrl - The URL containing the query parameters.
	 * @return {string} The sorted URL with the query parameters in alphabetical order.
	 */
	private sortQueryParams(wholeUrl: string): string {
		const url = wholeUrl.split("?");
		const baseUrl = url[0];
		const queryParam = url[1].split("&");

		const sortedUrl = `${baseUrl}?${queryParam.sort().join("&")}`;

		return this.fixedEncodeURIComponent(sortedUrl);
	}
	/**
	 * A recursive function that sorts the parameters of an object in alphabetical order.
	 *
	 * @param {unknown} value - The value whose object keys need to be sorted.
	 * @return {unknown} The value with object keys sorted at every level.
	 */
	private sortBodyParams(value: unknown): unknown {
		if (typeof value !== "object" || value === null) {
			return value;
		}

		if (Array.isArray(value)) {
			return value.map((item) => this.sortBodyParams(item));
		}

		const source = value as Record<string, unknown>;
		const sortedObject: Record<string, unknown> = {};
		for (const key of Object.keys(source).sort()) {
			sortedObject[key] = this.sortBodyParams(source[key]);
		}
		return sortedObject;
	}
	/**
	 * A function that creates a purified string based on the method, URL, and optional request body.
	 *
	 * @param {string} method - The HTTP method used.
	 * @param {string} wholeurl - The complete URL.
	 * @param {unknown} requestBody - The request body (optional).
	 * @return {string} The purified string generated from the input.
	 */
	private PurifiedString(
		method: string,
		wholeurl: string,
		requestBody?: unknown,
	): string {
		const baseArray: string[] = [];
		baseArray.push(method.toUpperCase());

		if (wholeurl.indexOf("?") >= 0) {
			baseArray.push(this.sortQueryParams(wholeurl));
		} else {
			baseArray.push(this.fixedEncodeURIComponent(wholeurl));
		}
		if (requestBody) {
			baseArray.push(
				this.fixedEncodeURIComponent(
					JSON.stringify(this.sortBodyParams(requestBody)),
				),
			);
		}

		return baseArray.join("&");
	}

	private fixedEncodeURIComponent = (str: string) => {
		return encodeURIComponent(str).replace(
			/[!'()*]/g,
			(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
		);
	};
}

// ── Stored secrets (mail passwords, OAuth tokens) ──────────────────────────

/** Prefix of the current stored-secret format: AES-256-GCM with ENCRYPTION_KEY. */
export const SECRET_V2_PREFIX = "enc:v2:";
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

function secretKey(): Buffer {
	const key = Buffer.from(__CONFIG__.SECRETS.ENCRYPTION_KEY, "utf8");
	if (key.length !== 32) {
		throw new Error("ENCRYPTION_KEY must be exactly 32 bytes");
	}
	return key;
}

/** True when `value` is in the current (v2) stored-secret format. */
export function isEncryptedSecretV2(value: unknown): boolean {
	return typeof value === "string" && value.startsWith(SECRET_V2_PREFIX);
}

/** True when `value` is in the legacy CryptoJS passphrase format. */
export function isLegacyEncryptedSecret(value: unknown): boolean {
	return typeof value === "string" && value.startsWith("U2FsdGVkX1");
}

/**
 * Encrypt a secret for storage: "enc:v2:" + base64url(iv | tag | ciphertext),
 * AES-256-GCM, so tampering is detected. Already-encrypted values and empty
 * strings are returned unchanged, so it is safe to call repeatedly.
 */
export function encryptSecret(plain: string | null | undefined): string {
	if (plain === null || plain === undefined || plain === "") return plain ?? "";
	if (isEncryptedSecretV2(plain)) return plain;
	const iv = crypto.randomBytes(GCM_IV_BYTES);
	const cipher = crypto.createCipheriv("aes-256-gcm", secretKey(), iv);
	const ciphertext = Buffer.concat([
		cipher.update(plain, "utf8"),
		cipher.final(),
	]);
	const tag = cipher.getAuthTag();
	return (
		SECRET_V2_PREFIX +
		Buffer.concat([iv, tag, ciphertext]).toString("base64url")
	);
}

/**
 * Decrypt a stored secret. v2 values use AES-256-GCM; anything else is
 * treated as the legacy CryptoJS passphrase format (keyed by `legacySecret`).
 * A legacy value that does not decrypt, or decrypts to "", is returned as is
 * (it was most likely stored in plain text).
 */
export function decryptSecret(
	stored: string | null | undefined,
	legacySecret: string,
): string {
	if (stored === null || stored === undefined || stored === "")
		return stored ?? "";
	if (isEncryptedSecretV2(stored)) {
		const raw = Buffer.from(stored.slice(SECRET_V2_PREFIX.length), "base64url");
		if (raw.length < GCM_IV_BYTES + GCM_TAG_BYTES) {
			throw new Error("Stored secret is malformed");
		}
		const iv = raw.subarray(0, GCM_IV_BYTES);
		const tag = raw.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES);
		const decipher = crypto.createDecipheriv("aes-256-gcm", secretKey(), iv);
		decipher.setAuthTag(tag);
		return Buffer.concat([
			decipher.update(raw.subarray(GCM_IV_BYTES + GCM_TAG_BYTES)),
			decipher.final(),
		]).toString("utf8");
	}
	// CryptoJS passphrase output always starts with base64("Salted__").
	// Anything else was never encrypted; decrypting it would yield garbage.
	if (!stored.startsWith("U2FsdGVkX1")) return stored;
	try {
		const legacy = CryptoJS.AES.decrypt(stored, legacySecret).toString(
			CryptoJS.enc.Utf8,
		);
		return legacy || stored;
	} catch {
		return stored;
	}
}
