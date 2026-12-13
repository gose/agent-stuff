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

test("allowlist permits loopback cliproxyapi and waylon requests and blocks non-local endpoints end-to-end", (t) => {
	const localProviders = {
		providers: {
			cliproxyapi: {
				baseUrl: "http://127.0.0.1:8317/v1",
				apiKey: "local",
				api: "openai-responses",
				models: [{ id: "gpt-6.2-sol", contextWindow: 500000, maxTokens: 128000 }],
			},
			waylon: {
				baseUrl: "https://waylon.lobster-exponential.ts.net/v1",
				apiKey: "local",
				api: "openai-completions",
				models: [{ id: "Qwen4-35B-A3B-EXL3-16GB", contextWindow: 16384, maxTokens: 2048 }],
			},
		},
	};

	const localAgent = agent(t, { "models.json": localProviders });
	const listed = localAgent.listModels();

	assert.ok(listed.includes("cliproxyapi/gpt-6.2-sol"));
	assert.ok(listed.includes("waylon/Qwen4-35B-A3B-EXL3-16GB"));

	const proxyRes = localAgent.prompt(["--provider", "cliproxyapi", "--model", "gpt-6.2-sol"]);
	assert.doesNotMatch(proxyRes.output, /Datasafe blocked/);

	const waylonRes = localAgent.prompt(["--provider", "waylon", "--model", "Qwen4-35B-A3B-EXL3-16GB"]);
	assert.doesNotMatch(waylonRes.output, /Datasafe blocked/);

	const urls = localAgent.fetches().map(({ url }) => url);
	assert.equal(urls.length, 2);
	assert.match(urls[0], /^http:\/\/127\.0\.0\.1:8317\/v1\//);
	assert.match(urls[1], /^https:\/\/waylon\.lobster-exponential\.ts\.net\/v1\//);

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
	const remoteListed = remoteAgent.listModels();
	assert.ok(!remoteListed.includes("cliproxyapi/gpt-6.2-sol"));
	assert.ok(!remoteListed.includes("waylon/Qwen4-35B-A3B-EXL3-16GB"));

	for (const [provider, model] of [
		["cliproxyapi", "gpt-6.2-sol"],
		["waylon", "Qwen4-35B-A3B-EXL3-16GB"],
	]) {
		const { status } = remoteAgent.prompt(["--provider", provider, "--model", model]);
		assert.notEqual(status, 0, provider);
		assert.equal(endpointAllowed(provider, "http://127.0.0.1:8317/v1"), true);
		assert.equal(endpointAllowed(provider, "http://localhost:11436/v1"), true);
		assert.equal(endpointAllowed(provider, "https://evil.example/v1"), false);
		assert.equal(endpointAllowed(provider, "not-a-url"), false);
	}

	assert.equal(endpointAllowed("waylon", "https://waylon.lobster-exponential.ts.net/v1"), true);
	assert.equal(endpointAllowed("cliproxyapi", "https://waylon.lobster-exponential.ts.net/v1"), false);

	assert.deepEqual(remoteAgent.fetches(), []);
});
