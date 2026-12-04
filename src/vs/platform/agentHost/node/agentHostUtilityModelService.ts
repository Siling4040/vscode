/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../base/common/async.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { type IAgentHostCredentialSource } from '../common/agentHostCredentials.js';
import { URI } from '../../../base/common/uri.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import { ILogService } from '../../log/common/log.js';
import { ITelemetryService } from '../../telemetry/common/telemetry.js';
import { AgentSession, type IAgentModelInfo } from '../common/agent.js';
import { getByokLmAgentModelId, getByokLmSelectionModelId, IByokLmChatRequest, IByokLmChatResult, IByokLmModelInfo, resolveByokLmEnablement } from '../common/agentHostByokLm.js';
import { AgentHostByokModelsEnabledConfigKey, AgentHostByokUtilityModelDefault, AgentHostByokUtilityModelDefaultConfigKey, AgentHostUtilitySmallModelConfigKey, platformRootSchema } from '../common/agentHostSchema.js';
import { readAgentModelByokIdentifier } from '../common/agentModelByokMeta.js';
import { readUsageInfoMeta } from '../common/meta/agentUsageMeta.js';
import { isModelRouterModelId } from '../common/modelRouter.js';
import { isAhpChatChannel, type ModelSelection, type URI as ProtocolURI } from '../common/state/sessionState.js';
import { IAgentHostSessionStateStore } from '../common/agentHostSessionStateStore.js';
import { createAgentChatContext } from './agentChatContext.js';
import { IAgentConfigurationService } from './agentConfigurationService.js';
import { IAgentHostAuthenticationService } from './agentHostAuthenticationService.js';
import { IAgentHostProviderService } from './agentHostProviderService.js';
import { AgentHostStateManager, IAgentHostStateManager } from './agentHostStateManager.js';
import { IByokLmBridgeRegistry } from './byokLmBridgeRegistry.js';
import { getUtilityModelCallFailureOutcome, reportUtilityModelCall, type IAgentHostUtilityModelCallTelemetryContext, type IAgentHostUtilityModelCallReport } from './shared/utilityModelCallTelemetry.js';
import { IAgentHostChatOwnershipService } from './agentHostChatOwnershipService.js';

/** LM API vendor of Copilot models; an override naming it is not a BYOK model. */
const COPILOT_VENDOR = 'copilot';

/** The session, and optionally the chat, whose selected main agent model a utility request serves. */
export interface IAgentHostUtilityModelContext {
	readonly session: ProtocolURI;
	readonly credentialSource?: IAgentHostCredentialSource;
	/** Defaults to the session's default chat. */
	readonly chat?: ProtocolURI;
	/**
	 * The model selected for the turn being served, when the caller runs before
	 * the provider has applied it (for example, titling a turn at admission).
	 */
	readonly model?: ModelSelection;
}

export const enum AgentHostUtilityModelUnavailableReason {
	/** The main agent model is BYOK and the BYOK default is `none`. */
	NotConfigured = 'notConfigured',
	/**
	 * A BYOK model is selected (as the main agent model or the utility model
	 * override) but cannot be reached, for example because the renderer that
	 * serves BYOK models is disconnected.
	 */
	ByokModelUnavailable = 'byokModelUnavailable',
}

/** Thrown when no utility model can serve a request; callers map {@link reason} to user-facing text. */
export class AgentHostUtilityModelUnavailableError extends Error {
	constructor(readonly reason: AgentHostUtilityModelUnavailableReason) {
		super(`No utility model is available: ${reason}`);
		this.name = 'AgentHostUtilityModelUnavailableError';
	}
}

export const IAgentHostUtilityModelService = createDecorator<IAgentHostUtilityModelService>('agentHostUtilityModelService');

export interface IAgentHostUtilityChatMessage {
	readonly role: 'system' | 'user' | 'assistant';
	readonly content: string;
}

export interface IAgentHostUtilityChatCompletionRequest {
	readonly messages: readonly IAgentHostUtilityChatMessage[];
	readonly temperature?: number;
	readonly maxTokens?: number;
	readonly telemetry: IAgentHostUtilityModelCallTelemetryContext;
}

export interface IAgentHostUtilityModelRequestOptions {
	readonly cancellationToken?: CancellationToken;
}

/** Runs small agent host completions through the renderer's configured utility model. */
export interface IAgentHostUtilityModelService {
	readonly _serviceBrand: undefined;

	/**
	 * Returns the assistant text for `request`.
	 *
	 * @throws {@link AgentHostUtilityModelUnavailableError} when no utility model is available.
	 */
	chatCompletion(context: IAgentHostUtilityModelContext, request: IAgentHostUtilityChatCompletionRequest, options?: IAgentHostUtilityModelRequestOptions): Promise<string>;
}

type UtilityModelRoute = { readonly vendor: string; readonly modelId: string };

const UTILITY_DEFAULT_TEMPERATURE = 0.1;
const UTILITY_DEFAULT_TOP_P = 1;

export class AgentHostUtilityModelService implements IAgentHostUtilityModelService {

	declare readonly _serviceBrand: undefined;

	constructor(
		private readonly _byokUtilityModelsSupported: boolean,
		@IAgentConfigurationService private readonly _configurationService: IAgentConfigurationService,
		@IByokLmBridgeRegistry private readonly _byokBridgeRegistry: IByokLmBridgeRegistry,
		@IAgentHostProviderService private readonly _providerService: IAgentHostProviderService,
		@IAgentHostStateManager private readonly _stateManager: AgentHostStateManager,
		@IAgentHostAuthenticationService private readonly _authenticationService: IAgentHostAuthenticationService,
		@ILogService private readonly _logService: ILogService,
		@IAgentHostChatOwnershipService private readonly _chatOwnership: IAgentHostChatOwnershipService,
		@IAgentHostSessionStateStore private readonly _sessionStateStore: IAgentHostSessionStateStore,
		@ITelemetryService private readonly _telemetryService: ITelemetryService,
	) { }

	async chatCompletion(context: IAgentHostUtilityModelContext, request: IAgentHostUtilityChatCompletionRequest, options?: IAgentHostUtilityModelRequestOptions): Promise<string> {
		const cancellationToken = options?.cancellationToken ?? CancellationToken.None;
		const route = this._byokUtilityModelsSupported ? this._resolveByokRoute(context) : undefined;
		if (!route) {
			throw new AgentHostUtilityModelUnavailableError(AgentHostUtilityModelUnavailableReason.NotConfigured);
		}
		const attributedRequest = { ...request, telemetry: { ...request.telemetry, agentSessionId: AgentSession.id(context.session) } };
		return this._byokChatCompletion(route.vendor, route.modelId, attributedRequest, cancellationToken);
	}

	private _resolveByokRoute(context: IAgentHostUtilityModelContext): UtilityModelRoute | undefined {
		const byokModels = this._byokModels();
		const rendererConnected = this._byokBridgeRegistry.getServingConnection() !== undefined;
		const override = this._resolveOverride(byokModels, rendererConnected);
		if (override) {
			return override;
		}

		const mainAgentModel = this._resolveByokMainAgentModel(context);
		if (mainAgentModel) {
			const byokDefault = this._byokUtilityModelDefault();
			if (byokDefault === 'none') {
				throw new AgentHostUtilityModelUnavailableError(AgentHostUtilityModelUnavailableReason.NotConfigured);
			}
			if (!rendererConnected) {
				this._logService.trace(`[AgentHostUtilityModelService] BYOK main agent model '${mainAgentModel}' is selected but no renderer serves BYOK models; not falling back to Copilot.`);
				throw new AgentHostUtilityModelUnavailableError(AgentHostUtilityModelUnavailableReason.ByokModelUnavailable);
			}
			switch (byokDefault) {
				case 'mainAgent': {
					const model = byokModels?.find(m => getByokLmAgentModelId(m) === mainAgentModel);
					if (!model) {
						throw new AgentHostUtilityModelUnavailableError(AgentHostUtilityModelUnavailableReason.ByokModelUnavailable);
					}
					return { vendor: model.vendor, modelId: getByokLmSelectionModelId(model) };
				}
				case 'copilot':
					break;
			}
		}
		return undefined;
	}

	/** The renderer's BYOK models, or `undefined` when BYOK is disabled for the agent host. */
	private _byokModels(): readonly IByokLmModelInfo[] | undefined {
		const { enabled } = resolveByokLmEnablement(this._configurationService.getRootValue(platformRootSchema, AgentHostByokModelsEnabledConfigKey));
		return enabled ? this._byokBridgeRegistry.getModels() : undefined;
	}

	/** Resolves a vendor and model ID override to a unique renderer model. */
	private _resolveOverride(byokModels: readonly IByokLmModelInfo[] | undefined, rendererConnected: boolean): UtilityModelRoute | undefined {
		const raw = this._configurationService.getRootValue(platformRootSchema, AgentHostUtilitySmallModelConfigKey);
		if (!raw) {
			return undefined;
		}
		const slashIndex = raw.indexOf('/');
		if (slashIndex <= 0 || slashIndex >= raw.length - 1) {
			this._logService.warn(`[AgentHostUtilityModelService] Ignoring malformed utility model override '${raw}' (expected '\${vendor}/\${id}').`);
			return undefined;
		}
		const vendor = raw.substring(0, slashIndex);
		const id = raw.substring(slashIndex + 1);
		if (vendor === COPILOT_VENDOR || !byokModels) {
			return undefined;
		}
		if (!rendererConnected) {
			this._logService.trace(`[AgentHostUtilityModelService] Utility model override '${raw}' is a BYOK model but no renderer serves BYOK models; not falling back to Copilot.`);
			throw new AgentHostUtilityModelUnavailableError(AgentHostUtilityModelUnavailableReason.ByokModelUnavailable);
		}
		const matches = byokModels.filter(m => m.vendor === vendor && m.id === id);
		if (matches.length !== 1) {
			this._logService.trace(`[AgentHostUtilityModelService] Utility model override '${raw}' matched ${matches.length} BYOK models; using the default behavior.`);
			return undefined;
		}
		return { vendor, modelId: getByokLmSelectionModelId(matches[0]) };
	}

	/** The agent model id of the chat's selected main agent model when it is a BYOK model. */
	private _resolveByokMainAgentModel(context: IAgentHostUtilityModelContext): string | undefined {
		const resolved = this._resolveMainAgentModel(context);
		if (!resolved) {
			return undefined;
		}
		const { model } = resolved;
		return model && model.modelSourceId === undefined && readAgentModelByokIdentifier(model) !== undefined ? model.id : undefined;
	}

	/** The chat's selected main agent model, and its catalog entry when the agent lists it. */
	private _resolveMainAgentModel(context: IAgentHostUtilityModelContext): { readonly model: IAgentModelInfo | undefined } | undefined {
		const chat = context.chat && isAhpChatChannel(context.chat) ? context.chat : this._chatOwnership.getDefaultChat(context.session);
		if (chat === undefined) {
			return undefined;
		}
		const agent = this._providerService.getProviderForChat(context.session, chat);
		if (!agent) {
			return undefined;
		}
		const state = this._stateManager.getChatState(chat) ?? (this._chatOwnership.isDefaultChat(context.session, chat) ? this._stateManager.getSessionState(context.session) : undefined);
		// Prefer the model of the turn being served: the provider applies a turn's
		// model after admission, and a chat that is not resident has no selection.
		// A model router is not a model; use its pick, or else the chat's applied model.
		const concrete = (candidate: ModelSelection | undefined) => candidate && !isModelRouterModelId(candidate.id) ? candidate : undefined;
		const routedModel = readUsageInfoMeta(state?.activeTurn?.usage).modelRouted?.chosenModel;
		const selection = concrete(context.model)
			?? (routedModel !== undefined ? { id: routedModel } : undefined)
			?? concrete(state?.activeTurn?.message.model)
			?? agent.chats.getModel?.(URI.parse(chat), createAgentChatContext(this._stateManager, this._authenticationService, context.session, chat, this._chatOwnership.resolveChatStorageResource(context.session, chat), this._sessionStateStore.peek(URI.parse(context.session))))
			?? concrete(state?.turns.at(-1)?.message.model);
		if (!selection) {
			return undefined;
		}
		return { model: agent.models.get().find(m => m.id === selection.id) };
	}

	private _byokUtilityModelDefault(): AgentHostByokUtilityModelDefault {
		return this._configurationService.getRootValue(platformRootSchema, AgentHostByokUtilityModelDefaultConfigKey) ?? 'none';
	}

	private async _byokChatCompletion(vendor: string, modelId: string, request: IAgentHostUtilityChatCompletionRequest, cancellationToken: CancellationToken): Promise<string> {
		const startTime = Date.now();
		const modelOptions: Record<string, unknown> = {
			temperature: request.temperature ?? UTILITY_DEFAULT_TEMPERATURE,
			top_p: UTILITY_DEFAULT_TOP_P,
			...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
		};
		const connection = this._byokBridgeRegistry.getServingConnection();
		if (!connection) {
			throw new AgentHostUtilityModelUnavailableError(AgentHostUtilityModelUnavailableReason.ByokModelUnavailable);
		}
		const report = (outcome: IAgentHostUtilityModelCallReport['outcome'], usage?: IByokLmChatResult['usage']) => {
			const callReport: IAgentHostUtilityModelCallReport = {
				context: request.telemetry,
				outcome,
				isBYOK: true,
				promptTokenCount: usage?.inputTokens,
				completionTokens: usage?.outputTokens,
				tokenCount: usage?.inputTokens !== undefined && usage.outputTokens !== undefined ? usage.inputTokens + usage.outputTokens : undefined,
				reasoningTokens: usage?.reasoningTokens,
				timeToComplete: Date.now() - startTime,
			};
			reportUtilityModelCall(this._telemetryService, callReport);
		};
		const bridgeRequest: IByokLmChatRequest = {
			vendor,
			modelId,
			input: request.messages.map(message => ({
				type: 'message',
				role: message.role,
				content: [{ type: 'text', text: message.content }],
			})),
			modelOptions,
		};
		this._logService.debug(`[AgentHostUtilityModelService] BYOK utility request: ${vendor}/${modelId}`);
		let result: IByokLmChatResult;
		try {
			CancellationToken.throwIfCanceled(cancellationToken);
			result = await raceCancellationError(connection.chat(bridgeRequest), cancellationToken);
		} catch (error) {
			report(cancellationToken.isCancellationRequested ? 'cancelled' : getUtilityModelCallFailureOutcome(error, undefined));
			throw error;
		}
		const text = result.error ? '' : result.output.flatMap(item => item.type === 'message' ? item.content.map(part => part.text) : []).join('');
		report(text ? 'success' : 'error', result.usage);
		if (result.error) {
			throw new Error(`BYOK utility request failed for ${vendor}/${modelId}: ${result.error}`);
		}
		if (!text) {
			throw new Error(`BYOK utility request for ${vendor}/${modelId} returned no text content`);
		}
		return text;
	}
}
