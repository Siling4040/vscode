/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Message } from '../state/protocol/state.js';
import { readMessagePresentation, readMessageReplacedTurn, withMessageHiddenFromTranscript, withMessageReplacedTurn, withMessageRequestHiddenFromTranscript as withVSCodeRequestHidden, withMessageSystemInitiatedLabel } from './vscode/agentMessageMeta.js';

export interface IAgentMessagePresentation {
	readonly hiddenFromTranscript: boolean;
	readonly requestHiddenFromTranscript: boolean;
	readonly systemInitiatedLabel?: string;
}

export function readAgentMessagePresentation(message: Message): IAgentMessagePresentation {
	return readMessagePresentation(message);
}

export function isMessageHiddenFromTranscript(message: Message): boolean {
	return readAgentMessagePresentation(message).hiddenFromTranscript;
}

export function isMessageRequestHiddenFromTranscript(message: Message): boolean {
	return readAgentMessagePresentation(message).requestHiddenFromTranscript;
}

export function readMessageSystemInitiatedLabel(message: Message): string | undefined {
	return readAgentMessagePresentation(message).systemInitiatedLabel;
}

export { readMessageReplacedTurn, withMessageHiddenFromTranscript, withMessageReplacedTurn, withMessageSystemInitiatedLabel };

export function withMessageRequestHiddenFromTranscript(message: Message, hidden: boolean | undefined): Message {
	return withVSCodeRequestHidden(message, hidden);
}

export function readAgentMessageRoundTripMetadata(_message: Pick<Message, '_meta'>): Record<string, unknown> | undefined {
	return undefined;
}
