
/**
 * Central API configuration.
 *
 * Responsibility:
 * Provide a consistent API base URL and resolve API endpoints.
 */

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL?.trim();

if (!API_BASE_URL) {
    throw new Error(
        "API base URL is not configured. Check your environment variables."
    );
}

let parsedApiUrl: URL;

try {
    parsedApiUrl = new URL(API_BASE_URL);
} catch {
    throw new Error(
        "Invalid API base URL. Check your VITE_API_BASE_URL configuration."
    );
}

if (
    parsedApiUrl.protocol !== "http:" &&
    parsedApiUrl.protocol !== "https:"
) {
    throw new Error(
        "Unsupported API URL protocol. Only HTTP and HTTPS are allowed."
    );
}

if (
    import.meta.env.PROD &&
    parsedApiUrl.protocol !== "https:"
) {
    throw new Error(
        "HTTPS is required for the production API."
    );
}
/**
 * Resolves an API endpoint against the configured base URL.
 *
 * @param endpoint - Relative API endpoint.
 * @param errorMessage - Custom error message for invalid endpoint input.
 * @returns Fully resolved API URL.
 *
 * @throws Error If the endpoint is empty or invalid.
 */
export function getApiUrl(
    endpoint: string,
    errorMessage = "API endpoint cannot be empty."
): string {

    const normalizedEndpoint = endpoint.trim();

    if (!normalizedEndpoint) {
        throw new Error(errorMessage);
    }
    if (
        /^[a-z][a-z\d+.-]*:/i.test(normalizedEndpoint) ||
        normalizedEndpoint.startsWith("//") ||
        normalizedEndpoint.includes("?") ||
        normalizedEndpoint.includes("#") ||
        normalizedEndpoint.includes("\\")
    ) {
        throw new Error(
            "API endpoint must be a valid relative API path."
        );
    }

    const resolvedUrl = new URL(
        normalizedEndpoint.replace(/^\/+/, ""),
        `${API_BASE_URL.replace(/\/+$/, "")}/`
    );

    if (resolvedUrl.origin !== parsedApiUrl.origin) {
        throw new Error(
            "API endpoint must belong to the configured API origin."
        );
    }
    
    const basePath = `${parsedApiUrl.pathname.replace(/\/+$/, "")}/`;

    if (!resolvedUrl.pathname.startsWith(basePath)) {
        throw new Error(
            "API endpoint must remain within the configured API base path."
        );
    }

    return resolvedUrl.toString();
}