// Manual IMAP check: IMAP_TEST_HOST=… IMAP_TEST_USER=… IMAP_TEST_PASS=… node test.js
const { ImapFlow } = require("imapflow");
for (const name of ["IMAP_TEST_HOST", "IMAP_TEST_USER", "IMAP_TEST_PASS"]) {
	if (!process.env[name]) throw new Error(`${name} must be set`);
}
const client = new ImapFlow({
	host: process.env.IMAP_TEST_HOST,
	port: Number(process.env.IMAP_TEST_PORT) || 993,
	logger: true,
	secure: true,
	auth: {
		user: process.env.IMAP_TEST_USER,
		pass: process.env.IMAP_TEST_PASS,
	},
});

async function listMailboxes() {
	try {
		await client.connect();
		// const mailboxes = await client.list();
		// console.log("Mailboxes:", mailboxes);
	} catch (error) {
		console.error("Error listing mailboxes:", error);
	}
}
listMailboxes();
