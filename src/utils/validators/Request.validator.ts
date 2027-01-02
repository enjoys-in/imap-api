import {
	CREATABLE_SPECIAL_USES,
	readSpecialUse,
} from "@/handlers/services/imapExtensions/createSpecialUse";
import { body, oneOf, query } from "express-validator";

// Allowed types
const allowedTypes = [
	"create",
	"rename",
	"delete",
	"subscribe",
	"unsubscribe",
	"status",
	"quota",
];

export const UserReqValidator = {
	test: [
		body("phone")
			.isString()
			.isLength({ min: 10, max: 10 })
			.withMessage("Mobile number should be 10 digits")
			.notEmpty()
			.withMessage("Please Provide Mobile Number"),
	],
};

// IMAP list wildcards (* and %) and control characters are never valid in a
// folder name we create or rename to.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point; they are rejected in folder names.
const FORBIDDEN_MAILBOX_CHARS = /[*%\u0000-\u001f\u007f]/;
const isInbox = (value: unknown) =>
	typeof value === "string" && value.trim().toUpperCase() === "INBOX";

const mailboxName = (field: string, label: string) =>
	body(field)
		.exists({ checkFalsy: true })
		.withMessage(`${label} is required`)
		.isString()
		.withMessage(`${label} must be a string`)
		.isLength({ min: 1, max: 255 })
		.withMessage(`${label} must be 1 to 255 characters long`)
		.custom((value: string) => !FORBIDDEN_MAILBOX_CHARS.test(value))
		.withMessage(`${label} must not contain *, % or control characters`);

export const validateMailboxOperation = [
	// Validate the `type` query parameter
	query("type")
		.isIn(allowedTypes)
		.withMessage(`type must be one of ${allowedTypes.join(", ")}`),

	// Always require `mailbox` in the body. Existing folders may legitimately
	// contain any character, so only creation is checked for wildcards.
	body("mailbox")
		.exists({ checkFalsy: true })
		.withMessage("mailbox is required")
		.isString()
		.withMessage("mailbox must be a string")
		.isLength({ min: 1, max: 255 })
		.withMessage("mailbox must be 1 to 255 characters long")
		.custom((value: string, { req }) => {
			const type = req.query?.type;
			if ((type === "delete" || type === "rename") && isInbox(value)) {
				throw new Error("INBOX cannot be deleted or renamed");
			}
			if (type === "create" && FORBIDDEN_MAILBOX_CHARS.test(value)) {
				throw new Error("mailbox must not contain *, % or control characters");
			}
			return true;
		}),

	body("parent").optional().isString().isLength({ min: 1, max: 255 }),
	body("name")
		.optional()
		.isString()
		.isLength({ min: 1, max: 255 })
		.custom((value: string) => !FORBIDDEN_MAILBOX_CHARS.test(value))
		.withMessage("name must not contain *, % or control characters"),
	// RFC 6154 role for a new folder, e.g. "\Archive" or "archive".
	body("specialUse")
		.optional({ values: "null" })
		.custom((value: unknown) => readSpecialUse(value) !== null)
		.withMessage(
			`specialUse must be one of ${CREATABLE_SPECIAL_USES.join(", ")}`,
		),

	// Conditionally validate `targetMailbox` if `type` is rename
	oneOf([
		// If type is not rename, skip targetMailbox validation
		query("type")
			.not()
			.equals("rename"),
		// If type is rename, targetMailbox must be present and a string
		[
			mailboxName("targetMailbox", "targetMailbox").custom((value: string) => {
				if (isInbox(value)) {
					throw new Error("Cannot rename a folder to INBOX");
				}
				return true;
			}),
		],
	]),
];
