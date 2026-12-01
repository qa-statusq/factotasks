/**
 * Shared test setup.
 *
 * TZ: the server runs in UTC and browsers run in India, but nothing in src/lib
 * may depend on the machine's zone. Running the suite in a zone that is
 * neither (and observes DST) catches any accidental local-time arithmetic.
 */
process.env.TZ = "America/Los_Angeles";

// A dummy, test-only signing secret (>= 32 chars, as auth.ts / upload-ticket.ts demand).
process.env.AUTH_SECRET ??= "test-only-secret-0123456789abcdef-not-for-production";
