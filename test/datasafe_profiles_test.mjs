import assert from "node:assert/strict";
import { test } from "node:test";
import { endpointAllowed } from "../extensions/datasafe/profiles.ts";
import { agent } from "./support/datasafe.mjs";

const providersOf = (ids) => [...new Set(ids.map((id) => id.split("/")[0]))].sort();

const customProvider = {
	providers: {
		custom: {
			baseUrl: "https://custom.example/v1",
			apiKey: "fake",
			api: "openai-completions",
			models: [{ id: "custom-model", contextWindow: 8192, maxTokens: 1024 }],
		},
	},
};

test("allowlist lists only profile providers and refuses to select others", (t) => {
	const a = agent(t, { "models.json": customProvider });

	assert.deepEqual(providersOf(a.listModels()), ["baseten", "openai"]);

	const { output } = a.prompt(["--provider", "anthropic", "--model", "claude-sonnet-4-6"]);

	assert.match(output, /Unknown provider "anthropic"/);
	assert.deepEqual(a.fetches(), []);
});

test("unrestricted exposes built-in and configured providers", (t) => {
	const a = agent(t, { "models.json": customProvider });
	const providers = providersOf(a.listModels(undefined, { mode: "unrestricted" }));

	for (const provider of ["anthropic", "custom", "openai", "openrouter"]) {
		assert.ok(providers.includes(provider), provider);
	}
});

test("catalog updates for pinned providers stay visible and usable", (t) => {
	const a = agent(t, {
		"models-store.json": {
			openai: {
				models: [
					{
						id: "gpt-catalog-update",
						name: "Catalog update",
						provider: "openai",
						api: "openai-responses",
						baseUrl: "https://api.openai.com/v1",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 8192,
						maxTokens: 1024,
					},
				],
				checkedAt: Date.now(),
				lastModified: Date.now(),
			},
		},
	});

	assert.ok(a.listModels("gpt-catalog-update").includes("openai/gpt-catalog-update"));

	const { output } = a.prompt(["--provider", "openai", "--model", "gpt-catalog-update"]);

	assert.doesNotMatch(output, /Datasafe blocked/);
	assert.match(a.fetches()[0].url, /^https:\/\/api\.openai\.com\/v1\/responses/);
});

test("an unknown profile fails closed to allowlist", (t) => {
	const a = agent(t);

	assert.deepEqual(providersOf(a.listModels(undefined, { mode: "not-a-profile" })), ["baseten", "openai"]);
});

test("a missing default model falls back to a model inside the profile", (t) => {
	const expected = {
		allowlist: /^https:\/\/(api\.openai\.com|inference\.baseten\.co)\//,
		unrestricted: /^https:\/\//,
	};

	for (const [mode, host] of Object.entries(expected)) {
		const a = agent(t, { "settings.json": { defaultProvider: "xai", defaultModel: "missing-model" } });
		const { output } = a.prompt([], { mode });
		const fetches = a.fetches();

		assert.doesNotMatch(output, /Datasafe blocked/, mode);
		assert.equal(fetches.length, 1, mode);
		assert.match(fetches[0].url, host, mode);
	}
});

test("resuming a session whose model left the profile falls back to a compliant model", (t) => {
	const a = agent(t);
	const session = ["--session-dir", `${a.dir}/sessions`];

	a.pi([...session, "--provider", "anthropic", "--model", "claude-sonnet-4-6", "-p", "secret"], {
		mode: "unrestricted",
	});
	const { output } = a.pi([...session, "--continue", "-p", "remember?"]);
	const urls = a.fetches().map(({ url }) => url);

	assert.doesNotMatch(output, /Datasafe blocked/);
	assert.equal(urls.length, 2);
	assert.match(urls[0], /^https:\/\/api\.anthropic\.com\//);
	assert.match(urls[1], /^https:\/\/api\.openai\.com\//);
});

test("requests to providers registered by other extensions outside the profile never leave the machine", (t) => {
	const a = agent(t);
	const { status } = a.prompt(["--provider", "foreign", "--model", "foreign-model"], { providers: ["foreign"] });

	assert.notEqual(status, 0);
	assert.deepEqual(a.fetches(), []);
});

const waylonHost = "waylon.example.test";

test("loopback endpoints require HTTP(S) for cliproxyapi, Waylon, and Splash", () => {
	for (const provider of ["cliproxyapi", "waylon", "splash"]) {
		assert.equal(endpointAllowed(provider, "http://127.0.0.1:8317/v1", undefined), true);
		assert.equal(endpointAllowed(provider, "http://localhost:11436/v1", undefined), true);
		assert.equal(endpointAllowed(provider, "https://[::1]/v1", undefined), true);
		assert.equal(endpointAllowed(provider, "ftp://localhost/v1", undefined), false);
		assert.equal(endpointAllowed(provider, "https://evil.example/v1", undefined), false);
		assert.equal(endpointAllowed(provider, "not-a-url", undefined), false);
	}
});

test("Waylon requires a bare hostname to allow a remote endpoint", () => {
	const url = `https://${waylonHost}/v1`;

	for (const host of [
		undefined,
		"",
		"   ",
		`https://${waylonHost}`,
		`${waylonHost}:8443`,
		`${waylonHost}/v1`,
		`user@${waylonHost}`,
	]) {
		assert.equal(endpointAllowed("waylon", url, host), false, host);
	}

	assert.equal(endpointAllowed("waylon", url, "  Waylon.Example.TEST  "), true);
	assert.equal(endpointAllowed("waylon", `https://${waylonHost}@evil.example/v1`, waylonHost), false);
	assert.equal(endpointAllowed("waylon", `https://${waylonHost}.evil.example/v1`, waylonHost), false);
	assert.equal(endpointAllowed("waylon", `ftp://${waylonHost}/v1`, waylonHost), false);
	assert.equal(endpointAllowed("waylon", "file:///etc/passwd", ""), false);
	assert.equal(endpointAllowed("waylon", "data:text/plain,hi", ""), false);
	assert.equal(endpointAllowed("cliproxyapi", url, waylonHost), false);
});

test("allowlist permits loopback and an explicitly configured Waylon host", (t) => {
	const options = { extra: { PI_DATASAFE_WAYLON_HOST: waylonHost } };
	const waylonArgs = ["--provider", "waylon", "--model", "Qwen4-35B-A3B-EXL3-16GB"];

	const localProviders = {
		providers: {
			cliproxyapi: {
				baseUrl: "http://127.0.0.1:8317/v1",
				apiKey: "local",
				api: "openai-responses",
				models: [{ id: "gpt-6.2-sol", contextWindow: 500000, maxTokens: 128000 }],
			},
			waylon: {
				baseUrl: `https://${waylonHost}/v1`,
				apiKey: "local",
				api: "openai-completions",
				models: [{ id: "Qwen4-35B-A3B-EXL3-16GB", contextWindow: 16384, maxTokens: 2048 }],
			},
		},
	};

	const localAgent = agent(t, { "models.json": localProviders });
	const unconfigured = localAgent.listModels();

	assert.ok(unconfigured.includes("cliproxyapi/gpt-6.2-sol"));
	assert.ok(!unconfigured.includes("waylon/Qwen4-35B-A3B-EXL3-16GB"));
	assert.ok(localAgent.prompt(waylonArgs).status > 0);
	assert.deepEqual(localAgent.fetches(), []);

	const listed = localAgent.listModels(undefined, options);

	assert.ok(listed.includes("cliproxyapi/gpt-6.2-sol"));
	assert.ok(listed.includes("waylon/Qwen4-35B-A3B-EXL3-16GB"));

	const proxyRes = localAgent.prompt(["--provider", "cliproxyapi", "--model", "gpt-6.2-sol"]);
	assert.doesNotMatch(proxyRes.output, /Datasafe blocked/);

	const waylonRes = localAgent.prompt(waylonArgs, options);
	assert.doesNotMatch(waylonRes.output, /Datasafe blocked/);

	const urls = localAgent.fetches().map(({ url }) => url);
	assert.equal(urls.length, 2);
	assert.match(urls[0], /^http:\/\/127\.0\.0\.1:8317\/v1\//);
	assert.equal(new URL(urls[1]).hostname, waylonHost);

	const remoteProviders = {
		providers: {
			cliproxyapi: {
				baseUrl: "https://evil.example/v1",
				apiKey: "local",
				api: "openai-responses",
				models: [{ id: "gpt-6.2-sol", contextWindow: 500000, maxTokens: 128000 }],
			},
			waylon: {
				baseUrl: "https://evil.example/v1",
				apiKey: "local",
				api: "openai-completions",
				models: [{ id: "Qwen4-35B-A3B-EXL3-16GB", contextWindow: 16384, maxTokens: 2048 }],
			},
		},
	};

	const remoteAgent = agent(t, { "models.json": remoteProviders });
	const remoteListed = remoteAgent.listModels(undefined, options);
	assert.ok(!remoteListed.includes("cliproxyapi/gpt-6.2-sol"));
	assert.ok(!remoteListed.includes("waylon/Qwen4-35B-A3B-EXL3-16GB"));

	for (const [provider, model] of [
		["cliproxyapi", "gpt-6.2-sol"],
		["waylon", "Qwen4-35B-A3B-EXL3-16GB"],
	]) {
		const { status } = remoteAgent.prompt(["--provider", provider, "--model", model], options);
		assert.notEqual(status, 0, provider);
	}

	assert.deepEqual(remoteAgent.fetches(), []);
});
