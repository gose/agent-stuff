import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { SideChat, failureReason } from "../extensions/btw/thread.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

const chunk = (delta, finish = null) =>
	`data: ${JSON.stringify({
		id: "chatcmpl-fixture",
		object: "chat.completion.chunk",
		created: 0,
		model: "assistant",
		choices: [{ index: 0, delta, finish_reason: finish }],
	})}\n\n`;

// Providers defined only in models.json are not visible to the side chat's isolated model runtime.
test("side chat works with a provider configured in models.json", async () => {
	const bodies = [];

	const server = http.createServer((request, response) => {
		let body = "";
		request.on("data", (data) => (body += data));
		request.on("end", () => {
			bodies.push(body);
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				chunk({ role: "assistant", content: "Check the restore." }) + chunk({}, "stop") + "data: [DONE]\n\n",
			);
		});
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

	const dir = mkdtempSync(path.join(tmpdir(), "btw-models-json-")),
		agent = path.join(dir, "agent"),
		file = path.join(dir, "session.jsonl");

	try {
		mkdirSync(agent);
		writeFileSync(
			path.join(agent, "models.json"),
			JSON.stringify({
				providers: {
					"btw-file": {
						baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
						apiKey: "fixture-not-a-secret",
						api: "openai-completions",
						models: [{ id: "assistant", contextWindow: 8192, maxTokens: 1024 }],
					},
				},
			}),
		);

		// Async so this process can serve the provider; stdin is closed so pi does not wait for piped input.
		const run = (prompt) =>
			new Promise((resolve, reject) => {
				const child = execFile(
					path.join(root, "node_modules/.bin/pi"),
					[
						"--offline",
						"--mode",
						"json",
						"--no-extensions",
						"--no-context-files",
						"--no-skills",
						"--no-prompt-templates",
						"--no-tools",
						"-e",
						path.join(root, "extensions/btw/index.ts"),
						"--provider",
						"btw-file",
						"--model",
						"assistant",
						"--session",
						file,
						prompt,
					],
					{ cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: agent }, timeout: 30_000 },
					(error) => (error ? reject(error) : resolve()),
				);

				child.stdin.end();
			});

		await run("Check the database backup");
		await run("/btw What should I check next?");

		const rows = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));

		assert.equal(rows.filter((r) => r.customType === "btw-chat-turn").length, 1);
		assert.ok(bodies.some((body) => body.includes("What should I check next?")));
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

test("real SDK credential resolution errors are reported without their commands or variables", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "btw-models-json-errors-")),
		provider = (fields) => ({
			baseUrl: "http://127.0.0.1:9/v1",
			api: "openai-completions",
			apiKey: "fixture-not-a-secret",
			models: [{ id: "assistant", contextWindow: 8192, maxTokens: 1024 }],
			...fields,
		});

	try {
		writeFileSync(
			path.join(dir, "models.json"),
			JSON.stringify({
				providers: {
					"key-command": provider({ apiKey: "!false MARKER" }),
					"key-env": provider({ apiKey: "$MARKER_MISSING_KEY" }),
					"header-command": provider({ headers: { "X-MARKER": "!false MARKER" } }),
					"header-env": provider({ headers: { "X-MARKER": "$MARKER_MISSING_HEADER" } }),
					"header-proxy": provider({ apiKey: "!false MARKER" }),
				},
			}),
		);

		const registry = new ModelRegistry(
			await ModelRuntime.create({ modelsPath: path.join(dir, "models.json"), authPath: path.join(dir, "auth.json") }),
		);

		for (const [id, expected] of [
			["key-command", "Could not resolve the API key for key-command from its shell command"],
			["key-env", "Could not resolve the API key for key-env from an environment variable"],
			["header-command", "Could not resolve a header for header-command from its shell command"],
			["header-env", "Could not resolve a header for header-env from an environment variable"],
			["header-proxy", "Could not resolve the API key for header-proxy from its shell command"],
		]) {
			const error = await registry.getProviderAuth(id).then(
				() => assert.fail(`${id} resolved`),
				(failure) => failure,
			);

			assert.match(error.message, /MARKER/);
			assert.equal(failureReason(error.message, id), expected);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("real side-chat failures surface fixed reasons without provider payloads or commands", async () => {
	const server = http.createServer((request, response) => {
		request.resume();
		request.on("end", () => {
			response.writeHead(429, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "Slow down MARKER" } }));
		});
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

	const dir = mkdtempSync(path.join(tmpdir(), "btw-models-json-failures-")),
		provider = (fields) => ({
			baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
			api: "openai-completions",
			apiKey: "fixture-not-a-secret",
			models: [{ id: "assistant", contextWindow: 8192, maxTokens: 1024 }],
			...fields,
		});

	try {
		writeFileSync(
			path.join(dir, "models.json"),
			JSON.stringify({
				providers: { "rate-limited": provider({}), "key-command": provider({ apiKey: "!false MARKER" }) },
			}),
		);

		const registry = new ModelRegistry(
			await ModelRuntime.create({ modelsPath: path.join(dir, "models.json"), authPath: path.join(dir, "auth.json") }),
		);

		for (const [id, reason] of [
			["rate-limited", "HTTP 429"],
			["key-command", "Could not resolve the API key for key-command from its shell command"],
		]) {
			const notices = [];

			const ctx = {
				mode: "json",
				cwd: dir,
				modelRegistry: registry,
				isIdle: () => true,
				sessionManager: { getBranch: () => [] },
				ui: { notify: (...args) => notices.push(args) },
			};

			const chat = new SideChat({ appendEntry() {}, sendUserMessage() {} }, "btw"),
				model = registry.find(id, "assistant");

			await chat.open(
				ctx,
				{ id: "btw", title: "BTW", model, seed: [], tools: [], systemPrompt: "Be brief." },
				"Explain",
			);
			assert.deepEqual(notices, [[`Request failed: ${reason}. No fallback or retry.`, "warning"]]);
		}
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});
