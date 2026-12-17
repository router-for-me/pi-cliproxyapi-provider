import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import {
	type Api,
	type AssistantMessageEventStream,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getApiProvider, stream, streamSimple, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROACTIVE_COMPACTION_ERROR_PREFIX } from "../extensions/auto-compact.ts";
import type { CliproxyCodexStreamSimple } from "../extensions/codex-stream.ts";
import * as codexStream from "../extensions/codex-stream.ts";
import providerExtension, { COMPAT_SOURCE_ID, resetCompatCoordinator } from "../extensions/index.ts";
import { AUTH_FILE_NAME } from "../extensions/lib.ts";

const CLIPROXYAPI_ENV_NAMES = [
	"CLIPROXYAPI_API_KEY",
	"CLIPROXYAPI_BASE_URL",
	"CLIPROXYAPI_FAST",
	"CLIPROXYAPI_PROVIDER_ID",
	"CLIPROXYAPI_PROVIDER_NAME",
	"CLIPROXYAPI_TRANSPORT",
] as const;

async function withTempAgentDir(run: (agentDir: string) => Promise<void>): Promise<void> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-cliproxyapi-extension-test-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousEnv = new Map(CLIPROXYAPI_ENV_NAMES.map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	for (const name of CLIPROXYAPI_ENV_NAMES) delete process.env[name];

	try {
		await run(agentDir);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		for (const [name, value] of previousEnv) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
		rmSync(agentDir, { recursive: true, force: true });
	}
}

function createPiMock(commands: Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>) {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const registeredModels = new Map<string, Model<Api>>();
	const pi = {
		registerCommand: vi.fn((name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
			commands.set(name, options);
		}),
		unregisterProvider: vi.fn((providerId: string) => {
			for (const key of registeredModels.keys()) {
				if (key.startsWith(`${providerId}/`)) registeredModels.delete(key);
			}
		}),
		registerProvider: vi.fn((providerId: string, config: Record<string, unknown>) => {
			const models = Array.isArray(config.models) ? config.models : [];
			for (const model of models) {
				const entry = model as Model<Api>;
				registeredModels.set(`${providerId}/${entry.id}`, {
					...entry,
					provider: providerId,
					api: config.api as Api,
					baseUrl: config.baseUrl as string,
				});
			}
		}),
		setModel: vi.fn(async () => true),
		on: vi.fn((event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		}),
	} as unknown as ExtensionAPI;
	const modelRegistry = {
		find: (providerId: string, modelId: string) => registeredModels.get(`${providerId}/${modelId}`),
	};
	return { pi, handlers, modelRegistry, registeredModels };
}

describe("pi 0.82.0 compatibility", () => {
	afterEach(() => {
		resetCompatCoordinator();
		unregisterApiProviders(COMPAT_SOURCE_ID);
	});

	it("registers oauth login and both speed commands without a dedicated /cliproxyapi command", async () => {
		await withTempAgentDir(async () => {
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi } = createPiMock(commands);
			const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(JSON.stringify({ models: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

			try {
				await expect(providerExtension(pi)).resolves.toBeUndefined();
				expect(fetchMock).not.toHaveBeenCalled();

				expect(commands.size).toBe(5);
				expect(commands.has("fast")).toBe(true);
				expect(commands.has("ultrafast")).toBe(true);
				expect(commands.has("pause")).toBe(true);
				expect(commands.has("continue")).toBe(true);
				expect(commands.has("cliproxyapi-refresh")).toBe(true);
				expect(commands.has("cliproxyapi")).toBe(false);
				expect(pi.unregisterProvider).toHaveBeenCalledWith("cliproxyapi");
				expect(pi.registerProvider).toHaveBeenCalledWith(
					"cliproxyapi",
					expect.objectContaining({
						name: "CLIProxyAPI",
						oauth: expect.any(Object),
					}),
				);
				// OAuth-only registration keeps `/login cliproxyapi` off the API-key selector.
				for (const [, config] of (pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls) {
					expect(config).not.toHaveProperty("apiKey");
				}
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it.each([
		["fast", "priority"],
		["ultrafast", "ultrafast"],
	] as const)("applies Fast pricing and sends the foreground tier after /%s", async (name, tier) => {
		await withTempAgentDir(async (agentDir) => {
			writeFileSync(
				join(agentDir, "cliproxyapi.json"),
				JSON.stringify({ baseUrl: "http://127.0.0.1:8317", apiKey: "stored-key" }),
				"utf8",
			);

			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, modelRegistry, registeredModels } = createPiMock(commands);
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (String(input).startsWith("https://models.dev/")) {
					return new Response(
						JSON.stringify({
							openai: {
								models: {
									"gpt-5.6-sol": {
										cost: { input: 5, output: 30, cache_read: 0.5, cache_write: 6.25 },
										experimental: {
											modes: {
												fast: {
													cost: { input: 10, output: 60, cache_read: 1, cache_write: 12.5 },
												},
											},
										},
									},
								},
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						models: [
							{ slug: "gpt-5.6-sol", service_tiers: [{ id: "flex" }] },
							{ slug: "custom-model", service_tiers: [], additional_speed_tiers: ["FAST"] },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});

			try {
				await providerExtension(pi);
				const currentModel = registeredModels.get("cliproxyapi/gpt-5.6-sol");
				expect(currentModel?.cost.input).toBe(5);
				const command = commands.get(name);
				if (!command || !currentModel) throw new Error(`/${name} or active model is unavailable`);
				const [, provider] = vi.mocked(pi.registerProvider).mock.calls.at(-1)!;
				const foregroundStream = provider.streamSimple!;
				const captureTier = async (
					send: (
						model: Model<Api>,
						context: TranscriptContext,
						options: SimpleStreamOptions & Record<string, unknown>,
					) => AssistantMessageEventStream,
					model: Model<Api>,
					options: SimpleStreamOptions & { fast?: boolean; serviceTier?: string } = {},
				) => {
					const request = vi.fn<typeof fetch>(
						async () =>
							new Response(
								'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
								{ headers: { "Content-Type": "text/event-stream" } },
							),
					);
					const result = await send(model, normalizeContext({ messages: [] }), {
						apiKey: "stored-key",
						transport: "sse",
						fetch: request,
						maxRetries: 0,
						...options,
					}).result();
					expect(result.errorMessage).toBeUndefined();
					expect(request).toHaveBeenCalledTimes(1);
					const body = request.mock.calls[0][1]?.body;
					const json = typeof body === "string" ? body : zstdDecompressSync(body as Uint8Array).toString("utf8");
					return (JSON.parse(json) as Record<string, unknown>).service_tier;
				};
				expect(await captureTier(foregroundStream, currentModel)).toBeUndefined();

				const ctx = {
					model: currentModel,
					modelRegistry,
					ui: { notify: vi.fn() },
				} as unknown as ExtensionCommandContext;
				await command.handler("", ctx);

				expect(pi.setModel).toHaveBeenCalledWith(
					expect.objectContaining({
						id: "gpt-5.6-sol",
						provider: "cliproxyapi",
						cost: { input: 10, output: 60, cacheRead: 1, cacheWrite: 12.5 },
					}),
				);

				const fastModel = vi.mocked(pi.setModel).mock.calls[0][0];
				expect(await captureTier(foregroundStream, fastModel)).toBe(tier);
				const unsupportedModel = registeredModels.get("cliproxyapi/custom-model")!;
				expect(await captureTier(foregroundStream, unsupportedModel)).toBeUndefined();
				for (const dispatch of [stream, streamSimple]) {
					expect(await captureTier(dispatch, fastModel)).toBeUndefined();
					expect(await captureTier(dispatch, fastModel, { fast: true })).toBe("priority");
					expect(await captureTier(dispatch, fastModel, { serviceTier: "priority" })).toBe("priority");
					expect(await captureTier(dispatch, fastModel, { serviceTier: "ultrafast", fast: true })).toBe(
						"ultrafast",
					);
				}

				await command.handler("", { ...ctx, model: fastModel });
				expect(await captureTier(foregroundStream, fastModel)).toBeUndefined();
				expect(pi.setModel).toHaveBeenLastCalledWith(
					expect.objectContaining({
						id: "gpt-5.6-sol",
						provider: "cliproxyapi",
						cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
					}),
				);
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("loads configured models without registering /cliproxyapi", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeFileSync(
				join(agentDir, AUTH_FILE_NAME),
				JSON.stringify({
					cliproxyapi: {
						type: "oauth",
						access: "stored-key",
						refresh: JSON.stringify({ baseUrl: "http://127.0.0.1:8317" }),
						expires: Date.now() + 60_000,
					},
				}),
				"utf8",
			);
			writeFileSync(
				join(agentDir, "cliproxyapi.json"),
				JSON.stringify({ baseUrl: "http://127.0.0.1:8317", apiKey: "stored-key" }),
				"utf8",
			);

			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi } = createPiMock(commands);
			const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(JSON.stringify({ models: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

			try {
				await expect(providerExtension(pi)).resolves.toBeUndefined();
				expect(fetchMock).toHaveBeenCalled();
				expect(commands.size).toBe(5);
				expect(commands.has("fast")).toBe(true);
				expect(commands.has("ultrafast")).toBe(true);
				expect(commands.has("pause")).toBe(true);
				expect(commands.has("continue")).toBe(true);
				expect(commands.has("cliproxyapi-refresh")).toBe(true);
				expect(commands.has("cliproxyapi")).toBe(false);
				expect(pi.registerProvider).toHaveBeenCalledWith(
					"cliproxyapi",
					expect.objectContaining({
						oauth: expect.any(Object),
					}),
				);
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("registers and unregisters cliproxyapi-codex-responses with the pi-ai compat dispatcher", async () => {
		await withTempAgentDir(async () => {
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, handlers } = createPiMock(commands);

			await providerExtension(pi);

			const provider = getApiProvider("cliproxyapi-codex-responses" as Api);
			expect(provider).toBeDefined();

			const testModel = {
				id: "gpt-5.6-terra",
				provider: "cliproxyapi",
				api: "cliproxyapi-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			expect(() => streamSimple(testModel, { messages: [] })).not.toThrow(
				/No API provider registered for api: cliproxyapi-codex-responses/,
			);
			expect(() => stream(testModel, { messages: [] })).not.toThrow(
				/No API provider registered for api: cliproxyapi-codex-responses/,
			);

			const shutdownHandlers = handlers.get("session_shutdown") ?? [];
			for (const handler of shutdownHandlers) {
				handler({}, {} as ExtensionContext);
			}

			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("keeps compat dispatcher isolated from foreground proactive compaction state", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeFileSync(
				join(agentDir, "cliproxyapi.json"),
				JSON.stringify({ baseUrl: "http://127.0.0.1:8317", apiKey: "stored-key" }),
				"utf8",
			);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ compaction: { enabled: true, reserveTokens: 65536 } }),
				"utf8",
			);
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, handlers } = createPiMock(commands);

			await providerExtension(pi);

			const testModel = {
				id: "gpt-5.6-terra",
				provider: "cliproxyapi",
				api: "cliproxyapi-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				contextWindow: 372000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			const mockCtx = {
				agentDir,
				cwd: agentDir,
				model: testModel,
				isProjectTrusted: () => false,
				getContextUsage: () => ({ tokens: 372000 - 65536 + 10 }),
			} as unknown as ExtensionContext;

			// Trigger session_start to initialize settingsManager
			const sessionStartHandlers = handlers.get("session_start") ?? [];
			for (const handler of sessionStartHandlers) {
				handler({}, mockCtx);
			}

			const turnEndHandlers = handlers.get("turn_end") ?? [];
			const overThresholdMessage = {
				role: "assistant",
				provider: "cliproxyapi",
				model: "gpt-5.6-terra",
				content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
				stopReason: "toolUse",
			};

			for (const handler of turnEndHandlers) {
				await handler({ message: overThresholdMessage }, mockCtx);
			}

			// Background compat dispatcher should not be intercepted by foreground proactive compaction
			const compatStream = streamSimple(testModel, { messages: [] }, { apiKey: "test-key" });
			expect(compatStream).toBeDefined();
			const compatResult = await compatStream.result().catch((err) => ({ errorMessage: String(err) }));
			expect(compatResult.errorMessage).not.toContain(PROACTIVE_COMPACTION_ERROR_PREFIX);

			// Foreground provider's streamSimple produces the proactive compaction overflow stream
			const foregroundConfig = (pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as {
				streamSimple: CliproxyCodexStreamSimple;
			};
			const foregroundStream = foregroundConfig.streamSimple(testModel, { messages: [] }, { apiKey: "test-key" });
			const foregroundMessage = await foregroundStream.result();
			expect(foregroundMessage.errorMessage).toContain(PROACTIVE_COMPACTION_ERROR_PREFIX);

			for (const handler of handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}
			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("manages shared compat registration across multiple interleaved instances", async () => {
		await withTempAgentDir(async () => {
			const commands1 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock1 = createPiMock(commands1);
			await providerExtension(mock1.pi);

			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeDefined();

			const commands2 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock2 = createPiMock(commands2);
			await providerExtension(mock2.pi);

			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeDefined();

			// Instance 1 shuts down, but Instance 2 is still active
			for (const handler of mock1.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			// Compat provider must still remain registered for Instance 2
			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeDefined();

			const testModel = {
				id: "gpt-5.6-terra",
				provider: "cliproxyapi",
				api: "cliproxyapi-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			expect(() => streamSimple(testModel, { messages: [] })).not.toThrow(
				/No API provider registered for api: cliproxyapi-codex-responses/,
			);

			// Instance 2 shuts down -> all instances are gone, provider is cleanly unregistered
			for (const handler of mock2.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("maintains registration when newer instance shuts down before older instance", async () => {
		await withTempAgentDir(async () => {
			const commands1 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock1 = createPiMock(commands1);
			await providerExtension(mock1.pi);

			const commands2 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock2 = createPiMock(commands2);
			await providerExtension(mock2.pi);

			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeDefined();

			// Newer instance (Instance 2) shuts down first
			for (const handler of mock2.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			// Compat provider must still remain registered because Instance 1 is still active
			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeDefined();

			const testModel = {
				id: "gpt-5.6-terra",
				provider: "cliproxyapi",
				api: "cliproxyapi-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			expect(() => streamSimple(testModel, { messages: [] })).not.toThrow(
				/No API provider registered for api: cliproxyapi-codex-responses/,
			);

			// Instance 1 shuts down -> now all instances are gone, cleanly unregisters
			for (const handler of mock1.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("manages compat registration across different provider IDs", async () => {
		await withTempAgentDir(async () => {
			const commands1 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock1 = createPiMock(commands1);
			await providerExtension(mock1.pi);

			// Second instance with a custom provider ID
			process.env.CLIPROXYAPI_PROVIDER_ID = "cliproxyapi-custom";
			const commands2 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock2 = createPiMock(commands2);
			await providerExtension(mock2.pi);

			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeDefined();

			const modelCustom = {
				id: "gpt-5.6-terra",
				provider: "cliproxyapi-custom",
				api: "cliproxyapi-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			const modelDefault = {
				id: "gpt-5.6-terra",
				provider: "cliproxyapi",
				api: "cliproxyapi-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			expect(() => streamSimple(modelCustom, { messages: [] }, { apiKey: "stored-key" })).not.toThrow();
			expect(() => streamSimple(modelDefault, { messages: [] }, { apiKey: "stored-key" })).not.toThrow();

			// Shut down custom provider instance
			for (const handler of mock2.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			// Custom provider calls now fail with provider-specific error
			expect(() => streamSimple(modelCustom, { messages: [] }, { apiKey: "stored-key" })).toThrow(
				/No active provider streamSimple handler registered for provider: cliproxyapi-custom/,
			);

			// Default provider still active
			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeDefined();
			expect(() => streamSimple(modelDefault, { messages: [] }, { apiKey: "stored-key" })).not.toThrow();

			// Unknown provider throws immediately
			const modelUnknown = {
				id: "gpt-5.6-terra",
				provider: "unknown-provider",
				api: "cliproxyapi-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;
			expect(() => streamSimple(modelUnknown, { messages: [] }, { apiKey: "stored-key" })).toThrow(
				/No active provider streamSimple handler registered for provider: unknown-provider/,
			);

			// Shut down default provider instance
			for (const handler of mock1.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			expect(getApiProvider("cliproxyapi-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("closes only the shutting-down session's Codex WebSocket on session_shutdown (Issue #26)", async () => {
		await withTempAgentDir(async () => {
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, handlers } = createPiMock(commands);

			const closeWebSocketSessionsMock = vi.fn();
			const originalLoadCliproxyCodexStreams = codexStream.loadCliproxyCodexStreams;
			const spy = vi.spyOn(codexStream, "loadCliproxyCodexStreams").mockImplementation(async (...args) => {
				const real = await originalLoadCliproxyCodexStreams(...args);
				return {
					...real,
					closeOpenAICodexWebSocketSessions: closeWebSocketSessionsMock,
				};
			});

			try {
				await providerExtension(pi);

				const shutdownHandlers = handlers.get("session_shutdown") ?? [];
				expect(shutdownHandlers.length).toBeGreaterThan(0);

				const ctx = {
					sessionManager: { getSessionId: () => "session-26" },
				} as unknown as ExtensionContext;
				for (const handler of shutdownHandlers) {
					handler({ type: "session_shutdown", reason: "quit" }, ctx);
				}

				expect(closeWebSocketSessionsMock).toHaveBeenCalledTimes(1);
				expect(closeWebSocketSessionsMock).toHaveBeenCalledWith("session-26");
			} finally {
				spy.mockRestore();
			}
		});
	});

	it("skips global Codex WebSocket cleanup when session_shutdown context has no sessionId", async () => {
		await withTempAgentDir(async () => {
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, handlers } = createPiMock(commands);

			const closeWebSocketSessionsMock = vi.fn();
			const originalLoadCliproxyCodexStreams = codexStream.loadCliproxyCodexStreams;
			const spy = vi.spyOn(codexStream, "loadCliproxyCodexStreams").mockImplementation(async (...args) => {
				const real = await originalLoadCliproxyCodexStreams(...args);
				return {
					...real,
					closeOpenAICodexWebSocketSessions: closeWebSocketSessionsMock,
				};
			});

			try {
				await providerExtension(pi);

				const shutdownHandlers = handlers.get("session_shutdown") ?? [];
				expect(shutdownHandlers.length).toBeGreaterThan(0);

				for (const handler of shutdownHandlers) {
					handler({ type: "session_shutdown", reason: "quit" }, {} as ExtensionContext);
					handler({ type: "session_shutdown", reason: "quit" }, {
						sessionManager: { getSessionId: () => "   " },
					} as unknown as ExtensionContext);
				}

				expect(closeWebSocketSessionsMock).not.toHaveBeenCalled();
			} finally {
				spy.mockRestore();
			}
		});
	});

	it("does not kill another session's in-flight Codex WebSocket stream on session_shutdown (Issue #61)", async () => {
		await withTempAgentDir(async () => {
			const sessionAId = "issue-61-session-a";
			const sessionBId = "issue-61-session-b";
			const socketsBySession = new Map<string, FakeSessionWebSocket>();
			let completeSessionB!: () => void;

			class FakeSessionWebSocket extends EventTarget {
				readyState = 0;
				closed = false;
				closeCalls: Array<{ code?: number; reason?: string }> = [];

				constructor(_url: string, _options?: unknown) {
					super();
					queueMicrotask(() => {
						this.readyState = 1;
						this.dispatchEvent(new Event("open"));
					});
				}

				send(data: string): void {
					const frame = JSON.parse(data) as { prompt_cache_key?: string };
					const sessionId = frame.prompt_cache_key ?? "";
					socketsBySession.set(sessionId, this);

					if (sessionId === sessionAId) {
						const item = {
							type: "message",
							id: "msg_a",
							role: "assistant",
							content: [{ type: "output_text", text: "session-a reply", annotations: [] }],
							status: "completed",
						};
						queueMicrotask(() => {
							this.dispatchEvent(
								new MessageEvent("message", {
									data: JSON.stringify({ type: "response.output_item.done", output_index: 0, item }),
								}),
							);
							this.dispatchEvent(
								new MessageEvent("message", {
									data: JSON.stringify({
										type: "response.completed",
										response: { id: "resp_a", status: "completed", output: [item] },
									}),
								}),
							);
						});
						return;
					}

					if (sessionId === sessionBId) {
						const item = {
							type: "message",
							id: "msg_b",
							role: "assistant",
							content: [{ type: "output_text", text: "session-b reply", annotations: [] }],
							status: "completed",
						};
						queueMicrotask(() => {
							this.dispatchEvent(
								new MessageEvent("message", {
									data: JSON.stringify({
										type: "response.output_item.added",
										output_index: 0,
										item: {
											type: "message",
											id: "msg_b",
											role: "assistant",
											content: [],
											status: "in_progress",
										},
									}),
								}),
							);
							this.dispatchEvent(
								new MessageEvent("message", {
									data: JSON.stringify({
										type: "response.output_text.delta",
										output_index: 0,
										content_index: 0,
										delta: "session-b ",
									}),
								}),
							);
						});
						completeSessionB = () => {
							if (this.closed) return;
							this.dispatchEvent(
								new MessageEvent("message", {
									data: JSON.stringify({ type: "response.output_item.done", output_index: 0, item }),
								}),
							);
							this.dispatchEvent(
								new MessageEvent("message", {
									data: JSON.stringify({
										type: "response.completed",
										response: { id: "resp_b", status: "completed", output: [item] },
									}),
								}),
							);
						};
					}
				}

				close(code?: number, reason?: string): void {
					if (this.closed) return;
					this.closed = true;
					this.closeCalls.push({ code, reason });
					this.readyState = 3;
					const closeEvent = Object.assign(new Event("close"), {
						code: code ?? 1000,
						reason: reason ?? "",
						wasClean: true,
					});
					this.dispatchEvent(closeEvent);
				}
			}

			const originalWebSocket = globalThis.WebSocket;
			const originalTransport = process.env.CLIPROXYAPI_TRANSPORT;
			(globalThis as unknown as { WebSocket: typeof FakeSessionWebSocket }).WebSocket = FakeSessionWebSocket;
			process.env.CLIPROXYAPI_TRANSPORT = "websocket-cached";

			const commandsA = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mockA = createPiMock(commandsA);
			const commandsB = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mockB = createPiMock(commandsB);

			try {
				await providerExtension(mockA.pi);
				await providerExtension(mockB.pi);

				const [, providerA] = vi.mocked(mockA.pi.registerProvider).mock.calls.at(-1)!;
				const [, providerB] = vi.mocked(mockB.pi.registerProvider).mock.calls.at(-1)!;
				const streamA = providerA.streamSimple! as CliproxyCodexStreamSimple;
				const streamB = providerB.streamSimple! as CliproxyCodexStreamSimple;

				const model = {
					id: "gpt-5.6-terra",
					name: "gpt-5.6-terra",
					provider: "cliproxyapi",
					api: "cliproxyapi-codex-responses" as Api,
					baseUrl: "http://127.0.0.1:8317",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 16384,
				} as Model<Api>;

				const resultA = await streamA(
					model,
					normalizeContext({
						messages: [{ role: "user", content: "hello a", timestamp: 1 }],
					}),
					{ apiKey: "sk-test", sessionId: sessionAId, maxRetries: 0 },
				).result();
				expect(resultA.stopReason).toBe("stop");

				const streamBHandle = streamB(
					model,
					normalizeContext({
						messages: [{ role: "user", content: "hello b", timestamp: 2 }],
					}),
					{ apiKey: "sk-test", sessionId: sessionBId, maxRetries: 0 },
				);
				let resolveTextDelta!: () => void;
				const sawTextDelta = new Promise<void>((resolve) => {
					resolveTextDelta = resolve;
				});
				const drainStreamB = (async () => {
					for await (const event of streamBHandle) {
						if (event.type === "text_delta") {
							resolveTextDelta();
						}
					}
				})();
				await sawTextDelta;

				const wsA = socketsBySession.get(sessionAId);
				const wsB = socketsBySession.get(sessionBId);
				expect(wsA).toBeDefined();
				expect(wsB).toBeDefined();
				expect(wsA?.closed).toBe(false);
				expect(wsB?.closed).toBe(false);

				// Shut down session A while session B is mid-stream.
				const ctxA = {
					sessionManager: { getSessionId: () => sessionAId },
				} as unknown as ExtensionContext;
				for (const handler of mockA.handlers.get("session_shutdown") ?? []) {
					handler({ type: "session_shutdown", reason: "quit" }, ctxA);
				}

				expect(wsA?.closed).toBe(true);
				expect(wsB?.closed).toBe(false);

				completeSessionB();
				await drainStreamB;
				const resultB = await streamBHandle.result();
				expect(resultB.stopReason).toBe("stop");
				expect(resultB.errorMessage).toBeUndefined();
				expect(resultB.content).toEqual([expect.objectContaining({ type: "text", text: "session-b reply" })]);

				// Shutting down session B closes its own cached WebSocket cleanly.
				const ctxB = {
					sessionManager: { getSessionId: () => sessionBId },
				} as unknown as ExtensionContext;
				for (const handler of mockB.handlers.get("session_shutdown") ?? []) {
					handler({ type: "session_shutdown", reason: "quit" }, ctxB);
				}
				expect(wsB?.closed).toBe(true);
			} finally {
				const cleanupStreams = await codexStream.loadCliproxyCodexStreams(["cliproxyapi"]);
				cleanupStreams.closeOpenAICodexWebSocketSessions(sessionAId);
				cleanupStreams.closeOpenAICodexWebSocketSessions(sessionBId);
				(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
				if (originalTransport === undefined) {
					delete process.env.CLIPROXYAPI_TRANSPORT;
				} else {
					process.env.CLIPROXYAPI_TRANSPORT = originalTransport;
				}
			}
		});
	});
});
