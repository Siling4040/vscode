/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hasKey } from '../../../../base/common/types.js';
import { type StringOrMarkdown, type ToolCallState, type ToolDefinition } from '../state/protocol/state.js';
import type { IAgentMetadataSource } from './metadata.js';
import { readToolCallMeta as readVSCodeToolCallMeta, type ToolKind } from './vscode/agentToolCallMeta.js';

export { copilotCliToolInputContract, isPresentationOnlyToolCall, toToolCallMeta } from './vscode/agentToolCallMeta.js';
export type { AgentFusionPhaseStatus, IFusionPhaseMeta, IToolCallHookDenialMeta, IToolCallMeta, IToolCallUiMeta, IToolSearchCandidate, ToolKind, ViewedResourceType } from './vscode/agentToolCallMeta.js';

export interface IAgentToolOutputChunk {
	readonly output: string;
	readonly isPty: boolean;
}

export interface IAgentClientToolPreferences {
	readonly defer?: 'auto' | 'never';
	readonly availability?: 'session' | 'userChats';
}

export function readToolCallMeta(source: IAgentMetadataSource) {
	return readVSCodeToolCallMeta(source);
}

/** Returns an elapsed duration only when both provider timestamps are valid and ordered. */
export function getToolCallDurationMs(startedAt: string | undefined, completedAt: string | undefined): number | undefined {
	const duration = startedAt && completedAt ? Date.parse(completedAt) - Date.parse(startedAt) : NaN;
	return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

export interface IToolCallPresentation {
	readonly toolKind?: ToolKind;
	readonly invocationMessage?: StringOrMarkdown;
	readonly pastTenseMessage?: StringOrMarkdown;
	readonly confirmationTitle?: StringOrMarkdown;
}

export function readToolCallPresentation(call: ToolCallState): IToolCallPresentation {
	const metadata = readVSCodeToolCallMeta(call);
	return {
		toolKind: metadata.toolKind,
		invocationMessage: call.invocationMessage,
		pastTenseMessage: hasKey(call, { pastTenseMessage: true }) ? call.pastTenseMessage : undefined,
	};
}

/**
 * Response text that a completed tool call carries, for a host that reports it through the call rather
 * than as a response part. Clients show it in place of the call.
 */
export function readToolCallResponseMarkdown(_call: ToolCallState): string | undefined {
	return undefined;
}

export function readAgentToolOutputDelta(_action: IAgentMetadataSource, _initial: Pick<ToolCallState, '_meta'>, _current: Pick<ToolCallState, '_meta'>): IAgentToolOutputChunk | undefined {
	return undefined;
}

export function withAgentToolPreferences<T extends ToolDefinition>(tool: T, _preferences: IAgentClientToolPreferences | undefined): T {
	return tool;
}
