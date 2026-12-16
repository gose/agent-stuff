export interface Profile {
	name: string;
	providers: readonly string[] | "all";
	status?: string;
}

const allowlist: Profile = {
	name: "allowlist",
	providers: ["openai", "claude-code", "google-vertex", "baseten", "splash", "cliproxyapi", "waylon"],
};

const localHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

const splashHosts = new Set([...localHosts, "server-2.tail6cc978.ts.net"]);

function hostnameOf(baseUrl: string): string | undefined {
	try {
		const { protocol, hostname } = new URL(baseUrl);

		if (protocol !== "http:" && protocol !== "https:") return undefined;

		return hostname || undefined;
	} catch {
		return undefined;
	}
}

export function endpointAllowed(provider: string, baseUrl: string, waylonHost: string | undefined): boolean {
	if (provider === "splash") {
		const hostname = hostnameOf(baseUrl);

		return hostname !== undefined && splashHosts.has(hostname);
	}

	if (provider === "cliproxyapi") {
		const hostname = hostnameOf(baseUrl);

		return hostname !== undefined && localHosts.has(hostname);
	}

	if (provider === "waylon") {
		const hostname = hostnameOf(baseUrl);
		const trustedHost = waylonHost?.trim().toLowerCase() || undefined;

		return hostname !== undefined && (localHosts.has(hostname) || hostname === trustedHost);
	}

	return true;
}

const profiles = new Map<string, Profile>([
	[allowlist.name, allowlist],
	["unrestricted", { name: "unrestricted", providers: "all", status: "[WARNING: UNRESTRICTED]" }],
]);

export function resolveProfile(mode: string | undefined): Profile {
	if (!mode) return allowlist;

	return (
		profiles.get(mode) ?? {
			...allowlist,
			status: `[WARNING: UNKNOWN DATASAFE MODE ${mode}, USING ALLOWLIST]`,
		}
	);
}
