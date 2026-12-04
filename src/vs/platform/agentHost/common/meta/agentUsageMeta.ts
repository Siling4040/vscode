/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { SessionState, UsageInfo } from '../state/protocol/state.js';
import { readUsageInfoMeta as readVSCodeUsage, type UsageInfoMeta as VSCodeUsage } from './vscode/agentUsageMeta.js';

export { compactAutoModeResolved, compactContextAttribution, createLocalModelTurnExecutionMeta, isAiCreditsStatus, readChatUsage, readLocalModelTurnExecution, withChatUsage, type AiCreditsStatus, type IAgentChatUsage } from './vscode/agentUsageMeta.js';

export interface IAgentLatestModelCall {
	readonly cost?: number;
	readonly cacheWriteTokens?: number;
	readonly cacheExpiresAt?: string;
	readonly reasoningTokens?: number;
	readonly reasoningEffort?: string;
	readonly finishReason?: string;
	readonly initiator?: string;
	readonly apiEndpoint?: string;
	readonly apiCallId?: string;
	readonly providerCallId?: string;
	readonly serviceRequestId?: string;
	readonly contentFilterTriggered?: boolean;
	readonly duration?: number;
	readonly interTokenLatencyMs?: number;
	readonly timeToFirstTokenMs?: number;
	readonly copilotUsage?: { readonly totalNanoAiu?: number; readonly [key: string]: unknown };
}

export interface UsageInfoMeta extends VSCodeUsage {
	readonly latestModelCall?: IAgentLatestModelCall;
}

export interface IAgentContextUsage {
	readonly currentTokens: number;
	readonly tokenLimit: number;
	readonly messagesLength: number;
	readonly conversationTokens?: number;
	readonly systemTokens?: number;
	readonly toolDefinitionsTokens?: number;
}


export function readUsageInfoMeta(usage: UsageInfo | undefined): UsageInfoMeta {
	return readVSCodeUsage(usage);
}

export function readAgentContextUsage(_session: Pick<SessionState, '_meta'>, _usage: UsageInfo | undefined): IAgentContextUsage | undefined {
	return undefined;
}
