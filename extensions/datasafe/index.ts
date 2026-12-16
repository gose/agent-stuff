import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { pinEndpoints, type Policy } from "./guard.ts";
import { endpointAllowed, resolveProfile } from "./profiles.ts";
import { vertexPolicy } from "./vertex.ts";

const policies = new Map<string, Policy>([["google-vertex", vertexPolicy]]);

const ConfiguredModel = Type.Object({ baseUrl: Type.Optional(Type.String()) });

const ConfiguredProvider = Type.Object({
	baseUrl: Type.Optional(Type.String()),
	models: Type.Optional(Type.Array(ConfiguredModel)),
});

const ModelsConfig = Type.Object({
	providers: Type.Optional(Type.Record(Type.String(), ConfiguredProvider)),
});

type ConfiguredProviderEntry = Static<typeof ConfiguredProvider>;

async function configuredProviders(): Promise<[string, ConfiguredProviderEntry][]> {
	try {
		const raw: string = await readFile(join(getAgentDir(), "models.json"), "utf8");
		const parsed = JSON.parse(raw);

		if (!Value.Check(ModelsConfig, parsed) || !parsed.providers) return [];

		return Object.entries(parsed.providers);
	} catch (error) {
		if (Value.Check(Type.Object({ code: Type.Literal("ENOENT") }), error)) return [];
		throw error;
	}
}

function configuredEndpointsAllowed(
	id: string,
	config: ConfiguredProviderEntry,
	waylonHost: string | undefined,
): boolean {
	if (config.baseUrl !== undefined && !endpointAllowed(id, config.baseUrl, waylonHost)) return false;

	for (const model of config.models ?? []) {
		const url = model.baseUrl ?? config.baseUrl;

		if (url === undefined || !endpointAllowed(id, url, waylonHost)) return false;
	}

	return true;
}

export default async function datasafe(pi: ExtensionAPI) {
	const profile = resolveProfile(process.env.PI_DATASAFE_MODE);
	// Set one trusted hostname (not a URL) in Pi's launch environment.
	const waylonHost = process.env.PI_DATASAFE_WAYLON_HOST;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui" && profile.status) ctx.ui.setStatus("datasafe", profile.status);
	});

	if (profile.providers === "all") return;
	const allowed = new Set(profile.providers);
	const builtins = builtinProviders();

	for (const provider of builtins) {
		if (!allowed.has(provider.id)) pi.registerProvider(provider.id, { models: [] });
		else pi.registerProvider(provider.id, pinEndpoints(provider, policies.get(provider.id)));
	}

	for (const [id, config] of await configuredProviders()) {
		if (
			!builtins.some((provider) => provider.id === id) &&
			(!allowed.has(id) || !configuredEndpointsAllowed(id, config, waylonHost))
		) {
			pi.registerProvider(id, { models: [] });
		}
	}

	pi.on("before_provider_request", (_event, ctx) => {
		const provider = ctx.model?.provider;
		const baseUrl = ctx.model?.baseUrl;

		if (provider && baseUrl && allowed.has(provider) && endpointAllowed(provider, baseUrl, waylonHost)) return;
		ctx.ui.notify(`Datasafe blocked ${provider ?? "an unknown provider"} outside the ${profile.name} profile`, "error");
		ctx.abort();

		return null;
	});
}
