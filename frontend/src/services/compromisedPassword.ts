/**
 * Compromised Password Detection Service
 *
 * Responsibility:
 * Detect whether a password appears in known data breaches
 * using the Have I Been Pwned (HIBP) Pwned Passwords API.
 *
 * Security:
 * - Generates SHA-1 locally for HIBP lookup only.
 * - Never transmits plaintext passwords.
 * - Never transmits complete SHA-1 hashes.
 * - Sends only the five-character SHA-1 prefix to Django.
 * - Compares returned SHA-1 suffixes locally.
 * - Rejects malformed or inconsistent API responses.
 * - Ignores zero-count HIBP padding entries.
 * - Deduplicates simultaneous requests for the same prefix.
 * - Uses HTTPS in production.
 *
 * Password storage must independently use Argon2id
 * on the backend.
 */

import { getApiUrl } from "@/config/api";

/**
 * Django endpoint for compromised-password verification.
 */
const COMPROMISED_PASSWORD_CHECK_API = getApiUrl(
    "auth/password/compromised-check/",
    "Unable to initialize the compromised password service. Please try again later."
);

/**
 * Result returned to the application.
 */
export interface CompromisedPasswordResult {
    compromised: boolean;
    count: number;
}

/**
 * Expected HIBP suffix entry returned by Django.
 */
interface PasswordHashEntry {
    suffix: string;
    count: number;
}

/**
 * Custom error for compromised-password verification.
 */
export class CompromisedPasswordCheckError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CompromisedPasswordCheckError";
    }
}

/**
 * SHA-1 and HIBP format constants.
 */
const SHA1_HASH_LENGTH = 40;
const SHA1_PREFIX_LENGTH = 5;
const SHA1_SUFFIX_LENGTH = SHA1_HASH_LENGTH - SHA1_PREFIX_LENGTH;

const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Validates an unknown value as a non-array object.
 */
function isRecord(data: unknown): data is Record<string, unknown> {
    return (
        typeof data === "object" &&
        data !== null &&
        !Array.isArray(data)
    );
}

/**
 * Generates a SHA-1 hash locally.
 *
 * SHA-1 is used exclusively for HIBP compatibility.
 * It must never be used for password storage.
 */
async function generateSHA1Hash(password: string): Promise<string> {
    try {
        const encodedPassword = new TextEncoder().encode(password);

        const hashBuffer = await globalThis.crypto.subtle.digest(
            "SHA-1",
            encodedPassword
        );

        const hash = Array.from(new Uint8Array(hashBuffer))
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("")
            .toUpperCase();

        if (
            hash.length !== SHA1_HASH_LENGTH ||
            !/^[A-F0-9]{40}$/.test(hash)
        ) {
            throw new CompromisedPasswordCheckError(
                "Unable to verify password security. Please try again."
            );
        }

        return hash;

    } catch (error) {

        if (error instanceof CompromisedPasswordCheckError) {
            throw error;
        }

        throw new CompromisedPasswordCheckError(
            "Unable to generate the password security fingerprint."
        );
    }
}

/**
 * Validates the HIBP response returned by Django.
 *
 * Each suffix must contain exactly 35 hexadecimal characters.
 * Each count must be a non-negative safe integer.
 *
 * Zero-count entries are padding and are discarded.
 */
function validatePasswordHashResponse(
    data: unknown
): PasswordHashEntry[] {

    if (
        !isRecord(data) ||
        !Object.hasOwn(data, "hashes") ||
        !Array.isArray(data.hashes)
    ) {
        throw new CompromisedPasswordCheckError(
            "Unable to verify password security. Please try again."
        );
    }

    const entries: PasswordHashEntry[] = [];
    const seenSuffixes = new Set<string>();

    for (const entry of data.hashes) {

        if (
            !isRecord(entry) ||
            !Object.hasOwn(entry, "suffix") ||
            !Object.hasOwn(entry, "count") ||
            typeof entry.suffix !== "string" ||
            typeof entry.count !== "number" ||
            !Number.isSafeInteger(entry.count) ||
            entry.count < 0 ||
            entry.suffix.length !== SHA1_SUFFIX_LENGTH ||
            !/^[A-F0-9]{35}$/.test(entry.suffix)
        ) {
            throw new CompromisedPasswordCheckError(
                "Unable to verify password security. Please try again."
            );
        }

        if (seenSuffixes.has(entry.suffix)) {
            throw new CompromisedPasswordCheckError(
                "Invalid password security response."
            );
        }

        seenSuffixes.add(entry.suffix);

        // Ignore artificial HIBP padding entries.
        if (entry.count === 0) {
            continue;
        }

        entries.push({
            suffix: entry.suffix,
            count: entry.count,
        });
    }

    return entries;
}

/**
 * Stores pending requests by SHA-1 prefix.
 *
 * This prevents duplicate simultaneous requests.
 * It is an optimization, NOT a security boundary.
 */
const pendingRequests = new Map<
    string,
    Promise<PasswordHashEntry[]>
>();

/**
 * Retrieves HIBP suffix entries through Django.
 *
 * Only the five-character prefix is transmitted.
 */
async function fetchPasswordHashRange(
    prefix: string
): Promise<PasswordHashEntry[]> {

    const existingRequest = pendingRequests.get(prefix);

    if (existingRequest) {
        return existingRequest;
    }

    const request = (async (): Promise<PasswordHashEntry[]> => {

        try {
            const response = await fetch(
                COMPROMISED_PASSWORD_CHECK_API,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ prefix }),
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                }
            );

            if (!response.ok) {
                throw new CompromisedPasswordCheckError(
                    "Unable to verify password security. Please try again."
                );
            }

            const data: unknown = await response.json();

            return validatePasswordHashResponse(data);

        } catch (error) {

            if (error instanceof CompromisedPasswordCheckError) {
                throw error;
            }

            if (
                error instanceof DOMException &&
                error.name === "TimeoutError"
            ) {
                throw new CompromisedPasswordCheckError(
                    "Password security checking is taking too long. Please try again."
                );
            }

            throw new CompromisedPasswordCheckError(
                "Password security verification failed. Please try again."
            );
        }
    })();

    pendingRequests.set(prefix, request);

    try {
        return await request;

    } finally {
        // Remove only the request belonging to this operation.
        if (pendingRequests.get(prefix) === request) {
            pendingRequests.delete(prefix);
        }
    }
}

/**
 * Checks whether a password has appeared in known data breaches.
 *
 * Only the five-character SHA-1 prefix is transmitted to Django.
 * The remaining 35 characters stay in the browser.
 *
 * @param password - Password to check.
 * @returns Compromised password status and breach count.
 */
export async function checkCompromisedPassword(
    password: string
): Promise<CompromisedPasswordResult> {

    if (typeof password !== "string" || password.length === 0) {
        throw new CompromisedPasswordCheckError(
            "A valid password is required for security verification."
        );
    }

    if (!globalThis.crypto?.subtle) {
        throw new CompromisedPasswordCheckError(
            "Secure password verification is unavailable in this browser."
        );
    }

    // Generate the complete SHA-1 digest locally.
    const hash = await generateSHA1Hash(password);

    // Separate the prefix and suffix.
    const prefix = hash.slice(0, SHA1_PREFIX_LENGTH);
    const suffix = hash.slice(SHA1_PREFIX_LENGTH);

    try {

        const entries = await fetchPasswordHashRange(prefix);

        // Compare the local suffix against returned HIBP entries.
        const matchingEntry = entries.find(
            (entry) => entry.suffix === suffix
        );

        return {
            compromised: matchingEntry !== undefined,
            count: matchingEntry?.count ?? 0,
        };

    } catch (error) {

        if (error instanceof CompromisedPasswordCheckError) {
            throw error;
        }

        throw new CompromisedPasswordCheckError(
            "Password security verification failed. Please try again."
        );
    }
}